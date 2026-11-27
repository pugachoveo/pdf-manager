/*
 * Merge, split and compress (see common.h for how errors and progress work).
 */
#include "encoder.h"

static pdf_document *open_pdf(fz_context *ctx, const char *path, const char *password)
{
	pdf_document *doc = pdf_open_document(ctx, path);
	if (pdf_needs_password(ctx, doc))
	{
		if (!password || !pdf_authenticate_password(ctx, doc, password))
		{
			pdf_drop_document(ctx, doc);
			fz_throw(ctx, FZ_ERROR_ARGUMENT, "password required: %s", path);
		}
	}
	return doc;
}

/* ------------------------------------------------------------------ merge */

int pm_merge(const char **inputs, int count, const char *output,
	pm_progress_fn progress, void *opaque, char *err, size_t errlen)
{
	fz_context *ctx = new_ctx(err, errlen);
	pdf_document *dst = NULL, *src = NULL;
	pdf_graft_map *map = NULL;
	int result = PM_OK;
	int i, p, n;

	if (!ctx)
		return PM_ERROR;

	fz_var(dst);
	fz_var(src);
	fz_var(map);
	fz_var(result);

	fz_try(ctx)
	{
		dst = pdf_create_document(ctx);
		for (i = 0; i < count && result == PM_OK; i++)
		{
			if (cancelled(progress, opaque, i, count))
			{
				result = PM_CANCELLED;
				break;
			}
			src = open_pdf(ctx, inputs[i], NULL);
			map = pdf_new_graft_map(ctx, dst);
			n = pdf_count_pages(ctx, src);
			for (p = 0; p < n; p++)
				pdf_graft_mapped_page(ctx, map, -1, src, p);
			pdf_drop_graft_map(ctx, map);
			map = NULL;
			pdf_drop_document(ctx, src);
			src = NULL;
		}
		if (result == PM_OK)
		{
			pdf_write_options opts = compact_write_options();
			pdf_save_document(ctx, dst, output, &opts);
			cancelled(progress, opaque, count, count);
		}
	}
	fz_always(ctx)
	{
		pdf_drop_graft_map(ctx, map);
		pdf_drop_document(ctx, src);
		pdf_drop_document(ctx, dst);
	}
	fz_catch(ctx)
	{
		set_err(err, errlen, fz_caught_message(ctx));
		result = PM_ERROR;
	}
	fz_drop_context(ctx);
	return result;
}

/* ------------------------------------------------------------------ split */

/*
 * Writes `part_count` files. Part k holds pages starts[k]..ends[k] (0-based,
 * inclusive) and is saved to outputs[k].
 */
int pm_split(const char *input, const char *password,
	const int *starts, const int *ends, const char **outputs, int part_count,
	pm_progress_fn progress, void *opaque, char *err, size_t errlen)
{
	fz_context *ctx = new_ctx(err, errlen);
	pdf_document *src = NULL, *dst = NULL;
	pdf_graft_map *map = NULL;
	int result = PM_OK;
	int k, p;

	if (!ctx)
		return PM_ERROR;

	fz_var(src);
	fz_var(dst);
	fz_var(map);
	fz_var(result);

	fz_try(ctx)
	{
		src = open_pdf(ctx, input, password);
		for (k = 0; k < part_count; k++)
		{
			if (cancelled(progress, opaque, k, part_count))
			{
				result = PM_CANCELLED;
				break;
			}
			dst = pdf_create_document(ctx);
			map = pdf_new_graft_map(ctx, dst);
			for (p = starts[k]; p <= ends[k]; p++)
				pdf_graft_mapped_page(ctx, map, -1, src, p);
			pdf_drop_graft_map(ctx, map);
			map = NULL;
			{
				pdf_write_options opts = compact_write_options();
				pdf_save_document(ctx, dst, outputs[k], &opts);
			}
			pdf_drop_document(ctx, dst);
			dst = NULL;
		}
		if (result == PM_OK)
			cancelled(progress, opaque, part_count, part_count);
	}
	fz_always(ctx)
	{
		pdf_drop_graft_map(ctx, map);
		pdf_drop_document(ctx, dst);
		pdf_drop_document(ctx, src);
	}
	fz_catch(ctx)
	{
		set_err(err, errlen, fz_caught_message(ctx));
		result = PM_ERROR;
	}
	fz_drop_context(ctx);
	return result;
}

/* ------------------------------------------------------------------ compress */

/*
 * image_dpi == 0: lossless — only removes unused/duplicate objects and recompresses
 *   streams; every pixel and every vector stays as it was.
 * image_dpi > 0: additionally scales images placed above ~1.5x that resolution down
 *   to it, stores colour/grey images as JPEG of `jpeg_quality` (when smaller) and drops
 *   data that only editors use (Illustrator/Photoshop private data, page thumbnails).
 */
static void strip_private_data(fz_context *ctx, pdf_document *doc)
{
	int i, n = pdf_count_pages(ctx, doc);
	pdf_dict_del(ctx, pdf_dict_get(ctx, pdf_trailer(ctx, doc), PDF_NAME(Root)), PDF_NAME(PieceInfo));
	for (i = 0; i < n; i++)
	{
		pdf_obj *page = pdf_lookup_page_obj(ctx, doc, i);
		pdf_dict_del(ctx, page, PDF_NAME(PieceInfo));
		pdf_dict_del(ctx, page, PDF_NAME(Thumb));
	}
}

int pm_compress(const char *input, const char *output, const char *password,
	int image_dpi, int jpeg_quality,
	pm_progress_fn progress, void *opaque, char *err, size_t errlen)
{
	fz_context *ctx = new_ctx(err, errlen);
	pdf_document *doc = NULL;
	int result = PM_OK;

	if (!ctx)
		return PM_ERROR;

	fz_var(doc);
	fz_var(result);

	fz_try(ctx)
	{
		doc = open_pdf(ctx, input, password);
		if (cancelled(progress, opaque, 0, 2))
			result = PM_CANCELLED;
		else
		{
			if (image_dpi > 0)
			{
				result = pm_downsample_images(ctx, doc, image_dpi, jpeg_quality > 0 ? jpeg_quality : 80, progress, opaque);
				strip_private_data(ctx, doc);
			}
			if (result != PM_OK || cancelled(progress, opaque, 1, 2))
				result = PM_CANCELLED;
			else
			{
				pdf_write_options opts = compact_write_options();
				pdf_save_document(ctx, doc, output, &opts);
				cancelled(progress, opaque, 2, 2);
			}
		}
	}
	fz_always(ctx)
		pdf_drop_document(ctx, doc);
	fz_catch(ctx)
	{
		set_err(err, errlen, fz_caught_message(ctx));
		result = PM_ERROR;
	}
	fz_drop_context(ctx);
	return result;
}

