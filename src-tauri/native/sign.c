/*
 * Puts signature / stamp images onto pages.
 *
 * Each placement is an image (PNG with transparency from the signature library)
 * and a PDF matrix that maps the unit square onto the page - position, size and
 * rotation are already worked out by the caller.
 *
 * as_annot == 0: imprinted into the page content, like ink on paper. The page's
 *   original content is wrapped in q/Q first so whatever graphics state it leaves
 *   behind can't shift or distort the stamp.
 * as_annot == 1: a Stamp annotation with our own appearance - it can be moved or
 *   deleted later in Acrobat. Marked printable.
 */
#include "common.h"

typedef struct
{
	int page;
	const char *image_path;
	float a, b, c, d, e, f;
} pm_placement;

typedef struct
{
	const char *path;
	fz_image *image;
	pdf_obj *ref;
} image_slot;

static image_slot *find_image(fz_context *ctx, pdf_document *doc, image_slot *slots, int *count, const char *path)
{
	int i;
	for (i = 0; i < *count; i++)
		if (!strcmp(slots[i].path, path))
			return &slots[i];
	slots[*count].path = path;
	slots[*count].image = fz_new_image_from_file(ctx, path);
	slots[*count].ref = NULL;
	slots[*count].ref = pdf_add_image(ctx, doc, slots[*count].image);
	return &slots[(*count)++];
}

/* The page's own Resources/XObject dictionary (copied down if inherited). */
static pdf_obj *page_xobjects(fz_context *ctx, pdf_document *doc, pdf_obj *page_obj)
{
	pdf_obj *res = pdf_dict_get(ctx, page_obj, PDF_NAME(Resources));
	pdf_obj *xobj;
	if (!res)
	{
		pdf_obj *inherited = pdf_dict_get_inheritable(ctx, page_obj, PDF_NAME(Resources));
		res = inherited ? pdf_copy_dict(ctx, inherited) : pdf_new_dict(ctx, doc, 2);
		pdf_dict_put_drop(ctx, page_obj, PDF_NAME(Resources), res);
	}
	xobj = pdf_dict_get(ctx, res, PDF_NAME(XObject));
	if (!xobj)
		xobj = pdf_dict_put_dict(ctx, res, PDF_NAME(XObject), 4);
	return xobj;
}

static pdf_obj *new_content_stream(fz_context *ctx, pdf_document *doc, const char *text)
{
	fz_buffer *buf = fz_new_buffer_from_copied_data(ctx, (const unsigned char *)text, strlen(text));
	pdf_obj *ref = NULL;
	fz_try(ctx)
		ref = pdf_add_stream(ctx, doc, buf, NULL, 0);
	fz_always(ctx)
		fz_drop_buffer(ctx, buf);
	fz_catch(ctx)
		fz_rethrow(ctx);
	return ref;
}

/* Contents becomes [ "q", original..., "Q", extra ] so the original content can't
 * leave a transformed coordinate system or clip behind for `extra`. */
static void append_content(fz_context *ctx, pdf_document *doc, pdf_obj *page_obj, fz_buffer *extra, int wrap)
{
	pdf_obj *old = pdf_dict_get(ctx, page_obj, PDF_NAME(Contents));
	pdf_obj *arr = pdf_new_array(ctx, doc, 4);
	pdf_obj *ref = NULL;
	int i;

	fz_var(ref);
	fz_try(ctx)
	{
		if (wrap)
		{
			ref = new_content_stream(ctx, doc, "q\n");
			pdf_array_push(ctx, arr, ref);
			pdf_drop_obj(ctx, ref);
			ref = NULL;
		}
		if (pdf_is_array(ctx, old))
			for (i = 0; i < pdf_array_len(ctx, old); i++)
				pdf_array_push(ctx, arr, pdf_array_get(ctx, old, i));
		else if (old)
			pdf_array_push(ctx, arr, old);
		if (wrap)
		{
			ref = new_content_stream(ctx, doc, "Q\n");
			pdf_array_push(ctx, arr, ref);
			pdf_drop_obj(ctx, ref);
			ref = NULL;
		}
		ref = pdf_add_stream(ctx, doc, extra, NULL, 0);
		pdf_array_push(ctx, arr, ref);
		pdf_dict_put(ctx, page_obj, PDF_NAME(Contents), arr);
	}
	fz_always(ctx)
	{
		pdf_drop_obj(ctx, ref);
		pdf_drop_obj(ctx, arr);
	}
	fz_catch(ctx)
		fz_rethrow(ctx);
}

int pm_place(const char *input, const char *output, const char *password,
	const pm_placement *items, int count, int as_annot,
	pm_progress_fn progress, void *opaque, char *err, size_t errlen)
{
	fz_context *ctx = new_ctx(err, errlen);
	pdf_document *doc = NULL;
	pdf_page *page = NULL;
	fz_buffer *buf = NULL;
	pdf_obj *res = NULL;
	image_slot *slots = NULL;
	int nslots = 0;
	int result = PM_OK;
	int i, p, pages;

	if (!ctx)
		return PM_ERROR;

	fz_var(doc);
	fz_var(page);
	fz_var(buf);
	fz_var(res);
	fz_var(slots);
	fz_var(nslots);
	fz_var(result);

	fz_try(ctx)
	{
		doc = pdf_open_document(ctx, input);
		if (pdf_needs_password(ctx, doc) && (!password || !pdf_authenticate_password(ctx, doc, password)))
			fz_throw(ctx, FZ_ERROR_ARGUMENT, "password required");
		pages = pdf_count_pages(ctx, doc);
		slots = fz_calloc(ctx, count > 0 ? count : 1, sizeof *slots);

		for (p = 0; p < pages && result == PM_OK; p++)
		{
			int wrapped = 0, any = 0, serial = 0;
			for (i = 0; i < count; i++)
				if (items[i].page == p)
					any = 1;
			if (!any)
				continue;
			if (cancelled(progress, opaque, p, pages))
			{
				result = PM_CANCELLED;
				break;
			}

			page = pdf_load_page(ctx, doc, p);
			for (i = 0; i < count; i++)
			{
				const pm_placement *it = &items[i];
				fz_matrix m;
				image_slot *slot;
				if (it->page != p)
					continue;
				m = fz_make_matrix(it->a, it->b, it->c, it->d, it->e, it->f);
				slot = find_image(ctx, doc, slots, &nslots, it->image_path);

				if (as_annot)
				{
					fz_rect bbox = fz_transform_rect(fz_unit_rect, m);
					pdf_annot *annot = pdf_create_annot(ctx, page, PDF_ANNOT_STAMP);
					fz_try(ctx)
					{
						res = pdf_new_dict(ctx, doc, 1);
						pdf_dict_puts(ctx, pdf_dict_put_dict(ctx, res, PDF_NAME(XObject), 1), "Im", slot->ref);
						buf = fz_new_buffer(ctx, 128);
						fz_append_printf(ctx, buf, "q %g %g %g %g %g %g cm /Im Do Q\n", m.a, m.b, m.c, m.d, m.e, m.f);
						pdf_set_annot_rect(ctx, annot, bbox);
						pdf_set_annot_appearance(ctx, annot, "N", NULL, fz_identity, bbox, res, buf);
						pdf_set_annot_flags(ctx, annot, PDF_ANNOT_IS_PRINT);
						pdf_dict_put_text_string(ctx, pdf_annot_obj(ctx, annot), PDF_NAME(T), "PDF Manager");
					}
					fz_always(ctx)
					{
						fz_drop_buffer(ctx, buf);
						buf = NULL;
						pdf_drop_obj(ctx, res);
						res = NULL;
						pdf_drop_annot(ctx, annot);
					}
					fz_catch(ctx)
						fz_rethrow(ctx);
				}
				else
				{
					pdf_obj *xobj = page_xobjects(ctx, doc, page->obj);
					char name[32];
					do
						snprintf(name, sizeof name, "PMSig%d", serial++);
					while (pdf_dict_gets(ctx, xobj, name));
					pdf_dict_puts(ctx, xobj, name, slot->ref);
					buf = fz_new_buffer(ctx, 128);
					fz_append_printf(ctx, buf, "q %g %g %g %g %g %g cm /%s Do Q\n", m.a, m.b, m.c, m.d, m.e, m.f, name);
					append_content(ctx, doc, page->obj, buf, !wrapped);
					wrapped = 1;
					fz_drop_buffer(ctx, buf);
					buf = NULL;
				}
			}
			fz_drop_page(ctx, (fz_page *)page);
			page = NULL;
		}
		if (result == PM_OK)
		{
			pdf_write_options opts = compact_write_options();
			pdf_save_document(ctx, doc, output, &opts);
			cancelled(progress, opaque, pages, pages);
		}
	}
	fz_always(ctx)
	{
		for (i = 0; i < nslots; i++)
		{
			pdf_drop_obj(ctx, slots[i].ref);
			fz_drop_image(ctx, slots[i].image);
		}
		fz_free(ctx, slots);
		fz_drop_buffer(ctx, buf);
		pdf_drop_obj(ctx, res);
		fz_drop_page(ctx, (fz_page *)page);
		pdf_drop_document(ctx, doc);
	}
	fz_catch(ctx)
	{
		set_err(err, errlen, fz_caught_message(ctx));
		result = PM_ERROR;
	}
	fz_drop_context(ctx);
	return result;
}
