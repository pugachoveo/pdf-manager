/*
 * Rasterize: every page becomes a single picture.
 *
 * Pages are rendered in horizontal bands and the rows are streamed into one
 * encoder (JPEG via MuPDF's bundled libjpeg, or lossless Flate), so even a 2 m
 * banner at 300 dpi (~660 Mpx, 2.6 GB as CMYK) never needs the whole picture in
 * memory at once - only one band plus the compressed output. Each page still gets
 * exactly one image: no seams.
 */
#include "encoder.h"

#define BAND_BYTES ((size_t)512 << 20)

/* The source page's `type` box in the new page's PDF coordinates (origin at the
 * bottom-left corner of the media box). Skipped when it equals the media box. */
static void copy_box(fz_context *ctx, pdf_obj *page_obj, fz_page *page, fz_box_type type,
	pdf_obj *name, fz_rect media, float page_h)
{
	fz_rect b = fz_bound_page_box(ctx, page, type);
	fz_rect r;
	if (fz_is_empty_rect(b))
		return;
	if (fabsf(b.x0 - media.x0) < 0.01f && fabsf(b.y0 - media.y0) < 0.01f &&
		fabsf(b.x1 - media.x1) < 0.01f && fabsf(b.y1 - media.y1) < 0.01f)
		return;
	r.x0 = b.x0 - media.x0;
	r.x1 = b.x1 - media.x0;
	r.y0 = page_h - (b.y1 - media.y0);
	r.y1 = page_h - (b.y0 - media.y0);
	pdf_dict_put_rect(ctx, page_obj, name, r);
}

/*
 * All layers, vectors, text, transparency and annotations are flattened into one
 * image per page at `dpi`. The whole media box is kept (bleed included) and the
 * Crop/Trim/Bleed/Art boxes are carried over, so trimming stays where it was.
 *
 * cmyk: render to DeviceCMYK (for print) instead of RGB.
 * jpeg_quality: 1..100 stores JPEG; 0 stores lossless (Flate).
 */
int pm_rasterize(const char *input, const char *output, const char *password,
	int dpi, int cmyk, int jpeg_quality,
	pm_progress_fn progress, void *opaque, char *err, size_t errlen)
{
	fz_context *ctx = new_ctx(err, errlen);
	fz_document *src = NULL;
	pdf_document *dst = NULL;
	fz_page *page = NULL;
	fz_display_list *list = NULL;
	fz_pixmap *pix = NULL;
	fz_device *dev = NULL;
	fz_buffer *data = NULL, *contents = NULL;
	pdf_obj *img_dict = NULL, *img_ref = NULL, *res = NULL, *page_obj = NULL;
	pm_encoder enc;
	int result = PM_OK;
	int i, n = 0;

	if (!ctx)
		return PM_ERROR;
	memset(&enc, 0, sizeof enc);

	fz_var(src);
	fz_var(dst);
	fz_var(page);
	fz_var(list);
	fz_var(pix);
	fz_var(dev);
	fz_var(data);
	fz_var(contents);
	fz_var(img_dict);
	fz_var(img_ref);
	fz_var(res);
	fz_var(page_obj);
	fz_var(result);

	fz_try(ctx)
	{
		src = fz_open_document(ctx, input);
		if (fz_needs_password(ctx, src) && (!password || !fz_authenticate_password(ctx, src, password)))
			fz_throw(ctx, FZ_ERROR_ARGUMENT, "password required");

		dst = pdf_create_document(ctx);
		n = fz_count_pages(ctx, src);
		for (i = 0; i < n && result == PM_OK; i++)
		{
			float zoom = dpi / 72.0f;
			fz_matrix ctm = fz_scale(zoom, zoom);
			fz_colorspace *cs = cmyk ? fz_device_cmyk(ctx) : fz_device_rgb(ctx);
			int ncomp = cmyk ? 4 : 3;
			fz_rect media;
			fz_irect area;
			float w, h;
			int pw, ph, band_h, y;

			if (cancelled(progress, opaque, i, n))
			{
				result = PM_CANCELLED;
				break;
			}

			page = fz_load_page(ctx, src, i);
			media = fz_bound_page_box(ctx, page, FZ_MEDIA_BOX);
			w = media.x1 - media.x0;
			h = media.y1 - media.y0;
			area = fz_round_rect(fz_transform_rect(media, ctm));
			pw = area.x1 - area.x0;
			ph = area.y1 - area.y0;
			if (pw <= 0 || ph <= 0)
				fz_throw(ctx, FZ_ERROR_ARGUMENT, "page %d is empty", i + 1);
			if (jpeg_quality > 0 && (pw > PM_JPEG_MAX_DIM || ph > PM_JPEG_MAX_DIM))
				fz_throw(ctx, FZ_ERROR_ARGUMENT,
					"page %d is %d x %d px at %d dpi; JPEG allows at most %d px per side",
					i + 1, pw, ph, dpi, PM_JPEG_MAX_DIM);

			/* Parse the page once; every band replays the same drawing commands. */
			list = fz_new_display_list_from_page(ctx, page);

			pm_encoder_begin(ctx, &enc, pw, ph, ncomp, dpi, jpeg_quality);

			band_h = (int)(BAND_BYTES / ((size_t)pw * ncomp));
			if (band_h < 1)
				band_h = 1;
			for (y = 0; y < ph; y += band_h)
			{
				int bh = ph - y < band_h ? ph - y : band_h;
				fz_irect band = fz_make_irect(area.x0, area.y0 + y, area.x1, area.y0 + y + bh);

				if (y > 0 && cancelled(progress, opaque, i, n))
				{
					result = PM_CANCELLED;
					break;
				}
				pix = fz_new_pixmap_with_bbox(ctx, cs, band, NULL, 0);
				if (cmyk)
					fz_clear_pixmap(ctx, pix); /* no ink = white */
				else
					fz_clear_pixmap_with_value(ctx, pix, 255);
				dev = fz_new_draw_device(ctx, fz_identity, pix);
				fz_run_display_list(ctx, list, dev, ctm, fz_rect_from_irect(band), NULL);
				fz_close_device(ctx, dev);
				fz_drop_device(ctx, dev);
				dev = NULL;
				pm_encoder_rows(ctx, &enc, fz_pixmap_samples(ctx, pix), bh, (size_t)fz_pixmap_stride(ctx, pix), pw * ncomp);
				fz_drop_pixmap(ctx, pix);
				pix = NULL;
			}
			if (result != PM_OK)
				break;
			data = pm_encoder_finish(ctx, &enc);
			fz_drop_display_list(ctx, list);
			list = NULL;

			img_dict = pdf_new_dict(ctx, dst, 8);
			pm_encoder_describe(ctx, &enc, img_dict, pw, ph, ncomp);
			pdf_dict_put(ctx, img_dict, PDF_NAME(ColorSpace), cmyk ? PDF_NAME(DeviceCMYK) : PDF_NAME(DeviceRGB));
			pm_encoder_drop(ctx, &enc);
			img_ref = pdf_add_stream(ctx, dst, data, img_dict, 1);
			fz_drop_buffer(ctx, data);
			data = NULL;
			pdf_drop_obj(ctx, img_dict);
			img_dict = NULL;

			res = pdf_new_dict(ctx, dst, 1);
			pdf_dict_puts(ctx, pdf_dict_put_dict(ctx, res, PDF_NAME(XObject), 1), "Im0", img_ref);

			contents = fz_new_buffer(ctx, 64);
			fz_append_printf(ctx, contents, "q %g 0 0 %g 0 0 cm /Im0 Do Q\n", w, h);

			page_obj = pdf_add_page(ctx, dst, fz_make_rect(0, 0, w, h), 0, res, contents);
			copy_box(ctx, page_obj, page, FZ_CROP_BOX, PDF_NAME(CropBox), media, h);
			copy_box(ctx, page_obj, page, FZ_TRIM_BOX, PDF_NAME(TrimBox), media, h);
			copy_box(ctx, page_obj, page, FZ_BLEED_BOX, PDF_NAME(BleedBox), media, h);
			copy_box(ctx, page_obj, page, FZ_ART_BOX, PDF_NAME(ArtBox), media, h);
			pdf_insert_page(ctx, dst, -1, page_obj);

			pdf_drop_obj(ctx, page_obj);
			page_obj = NULL;
			fz_drop_buffer(ctx, contents);
			contents = NULL;
			pdf_drop_obj(ctx, res);
			res = NULL;
			pdf_drop_obj(ctx, img_ref);
			img_ref = NULL;
			fz_drop_page(ctx, page);
			page = NULL;
		}
		if (result == PM_OK)
		{
			pdf_write_options opts = compact_write_options();
			opts.do_compress_images = 0; /* images are already encoded */
			pdf_save_document(ctx, dst, output, &opts);
			cancelled(progress, opaque, n, n);
		}
	}
	fz_always(ctx)
	{
		pm_encoder_drop(ctx, &enc);
		fz_drop_device(ctx, dev);
		fz_drop_pixmap(ctx, pix);
		fz_drop_display_list(ctx, list);
		pdf_drop_obj(ctx, page_obj);
		pdf_drop_obj(ctx, res);
		pdf_drop_obj(ctx, img_ref);
		pdf_drop_obj(ctx, img_dict);
		fz_drop_buffer(ctx, contents);
		fz_drop_buffer(ctx, data);
		fz_drop_page(ctx, page);
		pdf_drop_document(ctx, dst);
		fz_drop_document(ctx, src);
	}
	fz_catch(ctx)
	{
		set_err(err, errlen, fz_caught_message(ctx));
		result = PM_ERROR;
	}
	fz_drop_context(ctx);
	return result;
}
