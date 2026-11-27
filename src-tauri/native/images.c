/*
 * Lossy image compression that only touches image streams.
 *
 * 1. Every image XObject that can safely be re-encoded is loaded (cheap: pixels
 *    are not decoded yet).
 * 2. All pages are run through a tiny device that records the largest size each
 *    image is drawn at, which gives its real resolution on paper.
 * 3. Images noticeably sharper than the target are decoded, scaled down to the
 *    target dpi and stored as JPEG in the same object - page content, fonts,
 *    vectors, transparency and resources are left exactly as they were.
 *
 * Skipped on purpose: spot colours (Separation/DeviceN), Lab, stencil and
 * 1-bit images, colour-keyed images, soft masks, images with alpha. Huge images
 * are decoded and scaled in horizontal bands so they never need to fit in memory
 * uncompressed.
 */
#include "encoder.h"

#define DECODE_BUDGET ((size_t)512 << 20)

typedef struct
{
	pdf_obj *ref;
	fz_image *img;
	float max_w, max_h; /* largest drawn size, in points */
} img_use;

typedef struct
{
	fz_device super;
	img_use *uses;
	int count;
} use_device;

static void note_image(fz_context *ctx, fz_device *dev_, fz_image *img, fz_matrix ctm, float alpha, fz_color_params cp)
{
	use_device *dev = (use_device *)dev_;
	float w = sqrtf(ctm.a * ctm.a + ctm.b * ctm.b);
	float h = sqrtf(ctm.c * ctm.c + ctm.d * ctm.d);
	int i;
	(void)ctx;
	(void)alpha;
	(void)cp;
	for (i = 0; i < dev->count; i++)
	{
		if (dev->uses[i].img == img)
		{
			if (w > dev->uses[i].max_w)
				dev->uses[i].max_w = w;
			if (h > dev->uses[i].max_h)
				dev->uses[i].max_h = h;
			return;
		}
	}
}

/* The colour space of a re-encoded image, or NULL if the image should be left alone.
 * Indexed images come out expanded, so they get their base colour space. */
static pdf_obj *target_colorspace(fz_context *ctx, pdf_obj *cs)
{
	pdf_obj *name;
	if (pdf_is_name(ctx, cs))
	{
		if (pdf_name_eq(ctx, cs, PDF_NAME(DeviceGray)) || pdf_name_eq(ctx, cs, PDF_NAME(DeviceRGB)) ||
			pdf_name_eq(ctx, cs, PDF_NAME(DeviceCMYK)) || pdf_name_eq(ctx, cs, PDF_NAME(G)) ||
			pdf_name_eq(ctx, cs, PDF_NAME(RGB)) || pdf_name_eq(ctx, cs, PDF_NAME(CMYK)))
			return cs;
		return NULL;
	}
	if (!pdf_is_array(ctx, cs))
		return NULL;
	name = pdf_array_get(ctx, cs, 0);
	if (pdf_name_eq(ctx, name, PDF_NAME(ICCBased)))
	{
		int n = pdf_dict_get_int(ctx, pdf_array_get(ctx, cs, 1), PDF_NAME(N));
		return n == 1 || n == 3 || n == 4 ? cs : NULL;
	}
	if (pdf_name_eq(ctx, name, PDF_NAME(Indexed)) || pdf_name_eq(ctx, name, PDF_NAME(I)))
		return target_colorspace(ctx, pdf_array_get(ctx, cs, 1));
	return NULL;
}

static int is_candidate(fz_context *ctx, pdf_obj *ref, pdf_obj *smask_refs)
{
	pdf_obj *mask;
	if (!pdf_is_stream(ctx, ref))
		return 0;
	if (!pdf_name_eq(ctx, pdf_dict_get(ctx, ref, PDF_NAME(Subtype)), PDF_NAME(Image)))
		return 0;
	if (pdf_dict_get_bool(ctx, ref, PDF_NAME(ImageMask)))
		return 0;
	if (pdf_dict_get_int(ctx, ref, PDF_NAME(BitsPerComponent)) < 8 && !pdf_name_eq(ctx, pdf_dict_get(ctx, ref, PDF_NAME(Filter)), PDF_NAME(JPXDecode)))
		return 0;
	mask = pdf_dict_get(ctx, ref, PDF_NAME(Mask));
	if (pdf_is_array(ctx, mask))
		return 0; /* colour-key masking depends on exact sample values */
	if (pdf_dict_get_int(ctx, ref, PDF_NAME(SMaskInData)))
		return 0;
	if (pdf_array_contains(ctx, smask_refs, ref))
		return 0; /* it is somebody's soft mask */
	return target_colorspace(ctx, pdf_dict_get(ctx, ref, PDF_NAME(ColorSpace))) != NULL;
}

/* Decodes `img` and scales it to new_w x new_h, streaming the rows into `enc`.
 * Returns 0 when the image turns out unsuitable (alpha, odd colour space). */
static int encode_scaled(fz_context *ctx, fz_image *img, int new_w, int new_h, int quality,
	pm_encoder *enc, int *out_n)
{
	fz_pixmap *pix = NULL, *scaled = NULL;
	int n = fz_colorspace_n(ctx, img->colorspace);
	size_t full = (size_t)img->w * img->h * (n > 0 ? n : 4);
	int ok = 1;
	int band_rows, y0, started = 0;

	fz_var(pix);
	fz_var(scaled);
	fz_var(started);

	band_rows = full <= DECODE_BUDGET ? img->h : (int)(DECODE_BUDGET / ((size_t)img->w * (n > 0 ? n : 4)));
	band_rows &= ~7;
	if (band_rows < 8)
		band_rows = 8;

	fz_try(ctx)
	{
		for (y0 = 0; y0 < img->h && ok; y0 += band_rows)
		{
			int y1 = y0 + band_rows < img->h ? y0 + band_rows : img->h;
			int oy0 = (int)((double)y0 * new_h / img->h + 0.5);
			int oy1 = (int)((double)y1 * new_h / img->h + 0.5);
			int pn;
			if (oy1 <= oy0)
				continue;
			if (band_rows >= img->h)
			{
				/* Whole image at once; the ctm lets JPEGs decode pre-shrunk (fast). */
				fz_matrix ctm = fz_scale((float)new_w, (float)new_h);
				pix = fz_get_pixmap_from_image(ctx, img, NULL, &ctm, NULL, NULL);
			}
			else
			{
				fz_irect sub = fz_make_irect(0, y0, img->w, y1);
				pix = fz_get_pixmap_from_image(ctx, img, &sub, NULL, NULL, NULL);
			}
			pn = pix->n - pix->alpha;
			if (pix->alpha || !pix->colorspace || (pn != 1 && pn != 3 && pn != 4))
			{
				ok = 0;
				break;
			}
			scaled = fz_scale_pixmap(ctx, pix, 0, 0, (float)new_w, (float)(oy1 - oy0), NULL);
			fz_drop_pixmap(ctx, pix);
			pix = NULL;
			if (!scaled || scaled->w != new_w || scaled->h != oy1 - oy0 || scaled->alpha)
			{
				ok = 0;
				break;
			}
			if (!started)
			{
				pm_encoder_begin(ctx, enc, new_w, new_h, pn, 0, quality);
				started = 1;
				*out_n = pn;
			}
			pm_encoder_rows(ctx, enc, scaled->samples, scaled->h, (size_t)scaled->stride, new_w * pn);
			fz_drop_pixmap(ctx, scaled);
			scaled = NULL;
		}
	}
	fz_always(ctx)
	{
		fz_drop_pixmap(ctx, pix);
		fz_drop_pixmap(ctx, scaled);
	}
	fz_catch(ctx)
		fz_rethrow(ctx);
	return ok && started;
}

int pm_downsample_images(fz_context *ctx, pdf_document *doc, int target_dpi, int quality,
	pm_progress_fn progress, void *opaque)
{
	use_device *dev = NULL;
	pdf_obj *smasks = NULL;
	fz_page *page = NULL;
	fz_buffer *data = NULL;
	pm_encoder enc;
	img_use *uses = NULL;
	int count = 0, cap = 0, i, xlen, pages, result = PM_OK;

	memset(&enc, 0, sizeof enc);
	fz_var(dev);
	fz_var(smasks);
	fz_var(page);
	fz_var(data);
	fz_var(uses);
	fz_var(count);
	fz_var(result);

	fz_try(ctx)
	{
		/* Soft masks are left alone: collect every object used as one. */
		xlen = pdf_xref_len(ctx, doc);
		smasks = pdf_new_array(ctx, doc, 16);
		for (i = 1; i < xlen; i++)
		{
			pdf_obj *ref = pdf_new_indirect(ctx, doc, i, 0);
			fz_try(ctx)
			{
				if (pdf_is_stream(ctx, ref))
				{
					pdf_obj *sm = pdf_dict_get(ctx, ref, PDF_NAME(SMask));
					if (pdf_is_indirect(ctx, sm))
						pdf_array_push(ctx, smasks, sm);
				}
			}
			fz_always(ctx)
				pdf_drop_obj(ctx, ref);
			fz_catch(ctx)
				fz_ignore_error(ctx);
		}

		for (i = 1; i < xlen; i++)
		{
			pdf_obj *ref = pdf_new_indirect(ctx, doc, i, 0);
			fz_image *img = NULL;
			fz_try(ctx)
			{
				if (is_candidate(ctx, ref, smasks))
					img = pdf_load_image(ctx, doc, ref);
			}
			fz_catch(ctx)
			{
				fz_ignore_error(ctx);
				img = NULL;
			}
			if (!img)
			{
				pdf_drop_obj(ctx, ref);
				continue;
			}
			if (count == cap)
			{
				cap = cap ? cap * 2 : 64;
				uses = fz_realloc_array(ctx, uses, cap, img_use);
			}
			uses[count].ref = ref;
			uses[count].img = img;
			uses[count].max_w = uses[count].max_h = 0;
			count++;
		}

		if (count > 0)
		{
			/* Measure how big each image is actually drawn. */
			dev = fz_new_derived_device(ctx, use_device);
			dev->super.fill_image = note_image;
			dev->uses = uses;
			dev->count = count;
			pages = pdf_count_pages(ctx, doc);
			for (i = 0; i < pages; i++)
			{
				page = fz_load_page(ctx, (fz_document *)doc, i);
				fz_run_page(ctx, page, &dev->super, fz_identity, NULL);
				fz_drop_page(ctx, page);
				page = NULL;
			}
			fz_close_device(ctx, &dev->super);
		}

		for (i = 0; i < count; i++)
		{
			img_use *u = &uses[i];
			fz_image *img = u->img;
			float dpi_x, dpi_y, dpi;
			int new_w, new_h, n = 0;

			if (cancelled(progress, opaque, i, count))
			{
				result = PM_CANCELLED;
				break;
			}
			if (u->max_w <= 0 || u->max_h <= 0)
				continue; /* not drawn anywhere: garbage collection drops it */
			dpi_x = img->w * 72.0f / u->max_w;
			dpi_y = img->h * 72.0f / u->max_h;
			dpi = dpi_x < dpi_y ? dpi_x : dpi_y;
			if (dpi <= target_dpi * 1.5f)
				continue;
			new_w = (int)(img->w * target_dpi / dpi + 0.5f);
			new_h = (int)(img->h * target_dpi / dpi + 0.5f);
			if (new_w < 1)
				new_w = 1;
			if (new_h < 1)
				new_h = 1;

			memset(&enc, 0, sizeof enc);
			if (encode_scaled(ctx, img, new_w, new_h, quality, &enc, &n))
			{
				data = pm_encoder_finish(ctx, &enc);
				if (fz_buffer_storage(ctx, data, NULL) < (size_t)pdf_dict_get_int64(ctx, u->ref, PDF_NAME(Length)))
				{
					pdf_obj *old_cs = pdf_dict_get(ctx, u->ref, PDF_NAME(ColorSpace));
					pdf_obj *cs = target_colorspace(ctx, old_cs);
					if (cs != old_cs)
						pdf_dict_put(ctx, u->ref, PDF_NAME(ColorSpace), cs);
					pm_encoder_describe(ctx, &enc, u->ref, new_w, new_h, n);
					pdf_dict_del(ctx, u->ref, PDF_NAME(SMaskInData));
					pdf_update_stream(ctx, doc, u->ref, data, 1);
				}
				fz_drop_buffer(ctx, data);
				data = NULL;
			}
			pm_encoder_drop(ctx, &enc);
		}
	}
	fz_always(ctx)
	{
		pm_encoder_drop(ctx, &enc);
		fz_drop_buffer(ctx, data);
		fz_drop_page(ctx, page);
		fz_drop_device(ctx, dev ? &dev->super : NULL);
		for (i = 0; i < count; i++)
		{
			fz_drop_image(ctx, uses[i].img);
			pdf_drop_obj(ctx, uses[i].ref);
		}
		fz_free(ctx, uses);
		pdf_drop_obj(ctx, smasks);
	}
	fz_catch(ctx)
		fz_rethrow(ctx);
	return result;
}
