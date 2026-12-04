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
 *
 * A placement can also be text (a date, a name): real vector text in a system font,
 * selectable and searchable. Each text becomes a Form XObject whose unit square
 * maps onto its box, so it is placed exactly like an image. The texts are first
 * built in a scratch document so the font can be subset there (only the glyphs we
 * use), without touching the fonts of the document being signed, and then grafted
 * across.
 */
#include "common.h"

typedef struct
{
	int page;
	const char *image_path; /* PNG from the library, or NULL for text */
	const char *text;       /* UTF-8, lines separated by '\n'; NULL for images */
	const char *font_path;
	float font_size;        /* points */
	float box_w, box_h;     /* text box in points */
	float pad;              /* left padding inside the box, points */
	float r, g, bl;         /* text colour, 0..1 */
	float a, b, c, d, e, f;
} pm_placement;

/* One text placement as a Form XObject in `doc`: drawn in a w x h point box (y up),
 * with /Matrix scaling that box onto the unit square. The BBox is kept generous so
 * slight width differences between the screen font and this one never clip. */
static pdf_obj *make_text_form(fz_context *ctx, pdf_document *doc, fz_font *font, const pm_placement *it)
{
	pdf_obj *res = NULL, *form = NULL;
	fz_buffer *buf = NULL;
	fz_device *dev = NULL;
	fz_text *text = NULL;
	char *copy = NULL;
	float s = it->font_size, w = it->box_w, h = it->box_h;
	float asc = fz_font_ascender(ctx, font), desc = fz_font_descender(ctx, font);
	float rgb[3];
	int lines = 1, i;
	const char *p;

	rgb[0] = it->r;
	rgb[1] = it->g;
	rgb[2] = it->bl;
	for (p = it->text; *p; p++)
		if (*p == '\n')
			lines++;

	fz_var(res);
	fz_var(buf);
	fz_var(dev);
	fz_var(text);
	fz_var(copy);
	fz_var(form);
	fz_try(ctx)
	{
		float line_h = h / lines;
		char *line, *next;
		res = pdf_new_dict(ctx, doc, 2);
		buf = fz_new_buffer(ctx, 256);
		dev = pdf_new_pdf_device(ctx, doc, fz_identity, res, buf);
		text = fz_new_text(ctx);
		copy = fz_strdup(ctx, it->text);
		for (i = 0, line = copy; line; i++, line = next)
		{
			/* Same layout as the screen: each line centred in its own line box. */
			float base = h - (i + 1) * line_h + (line_h - s * (asc - desc)) / 2 - s * desc;
			next = strchr(line, '\n');
			if (next)
				*next++ = 0;
			if (*line)
				fz_show_string(ctx, text, font, fz_make_matrix(s, 0, 0, s, it->pad, base), line, 0, 0, FZ_BIDI_LTR, FZ_LANG_UNSET);
		}
		fz_fill_text(ctx, dev, text, fz_identity, fz_device_rgb(ctx), rgb, 1, fz_default_color_params);
		fz_close_device(ctx, dev);
		form = pdf_new_xobject(ctx, doc, fz_make_rect(-w, -h, 2 * w, 2 * h), fz_scale(1 / w, 1 / h), res, buf);
	}
	fz_always(ctx)
	{
		fz_free(ctx, copy);
		fz_drop_text(ctx, text);
		fz_drop_device(ctx, dev);
		fz_drop_buffer(ctx, buf);
		pdf_drop_obj(ctx, res);
	}
	fz_catch(ctx)
	{
		pdf_drop_obj(ctx, form);
		fz_rethrow(ctx);
	}
	return form;
}

/* Builds every text placement in a scratch document, subsets the font there and
 * grafts the forms into `doc`. refs[i] is set for each text item (NULL otherwise). */
static void make_text_forms(fz_context *ctx, pdf_document *doc, const pm_placement *items, int count, pdf_obj **refs)
{
	pdf_document *scratch = NULL;
	pdf_graft_map *map = NULL;
	pdf_obj **forms = NULL;
	pdf_obj *res = NULL, *xobj, *page = NULL;
	fz_buffer *contents = NULL;
	fz_font *font = NULL;
	const char *font_path = NULL;
	int i, any = 0;

	for (i = 0; i < count; i++)
		if (items[i].text)
		{
			any = 1;
			font_path = items[i].font_path;
		}
	if (!any)
		return;

	fz_var(scratch);
	fz_var(map);
	fz_var(forms);
	fz_var(res);
	fz_var(page);
	fz_var(contents);
	fz_var(font);
	fz_try(ctx)
	{
		if (!font_path || !*font_path)
			fz_throw(ctx, FZ_ERROR_ARGUMENT, "no font for text");
		font = fz_new_font_from_file(ctx, NULL, font_path, 0, 0);
		scratch = pdf_create_document(ctx);
		forms = fz_calloc(ctx, count, sizeof *forms);
		res = pdf_new_dict(ctx, scratch, 1);
		xobj = pdf_dict_put_dict(ctx, res, PDF_NAME(XObject), count);
		contents = fz_new_buffer(ctx, 64);
		for (i = 0; i < count; i++)
		{
			char name[32];
			if (!items[i].text)
				continue;
			forms[i] = make_text_form(ctx, scratch, font, &items[i]);
			snprintf(name, sizeof name, "T%d", i);
			pdf_dict_puts(ctx, xobj, name, forms[i]);
			fz_append_printf(ctx, contents, "/%s Do\n", name);
		}
		/* A page that uses every form, so the subsetter sees all glyphs. */
		page = pdf_add_page(ctx, scratch, fz_make_rect(0, 0, 100, 100), 0, res, contents);
		pdf_insert_page(ctx, scratch, -1, page);
		fz_try(ctx)
			pdf_subset_fonts(ctx, scratch, 0, NULL);
		fz_catch(ctx)
		{
			/* A full (bigger) font still works. */
			fz_rethrow_if(ctx, FZ_ERROR_SYSTEM);
			fz_report_error(ctx);
		}

		map = pdf_new_graft_map(ctx, doc);
		for (i = 0; i < count; i++)
			if (forms[i])
				refs[i] = pdf_graft_mapped_object(ctx, map, forms[i]);
	}
	fz_always(ctx)
	{
		if (forms)
			for (i = 0; i < count; i++)
				pdf_drop_obj(ctx, forms[i]);
		fz_free(ctx, forms);
		pdf_drop_graft_map(ctx, map);
		pdf_drop_obj(ctx, page);
		pdf_drop_obj(ctx, res);
		fz_drop_buffer(ctx, contents);
		pdf_drop_document(ctx, scratch);
		fz_drop_font(ctx, font);
	}
	fz_catch(ctx)
		fz_rethrow(ctx);
}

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
	pdf_obj **text_refs = NULL;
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
	fz_var(text_refs);
	fz_var(nslots);
	fz_var(result);

	fz_try(ctx)
	{
		doc = pdf_open_document(ctx, input);
		if (pdf_needs_password(ctx, doc) && (!password || !pdf_authenticate_password(ctx, doc, password)))
			fz_throw(ctx, FZ_ERROR_ARGUMENT, "password required");
		pages = pdf_count_pages(ctx, doc);
		slots = fz_calloc(ctx, count > 0 ? count : 1, sizeof *slots);
		text_refs = fz_calloc(ctx, count > 0 ? count : 1, sizeof *text_refs);
		make_text_forms(ctx, doc, items, count, text_refs);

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
				pdf_obj *ref;
				if (it->page != p)
					continue;
				m = fz_make_matrix(it->a, it->b, it->c, it->d, it->e, it->f);
				ref = it->text ? text_refs[i] : find_image(ctx, doc, slots, &nslots, it->image_path)->ref;

				if (as_annot)
				{
					fz_rect bbox = fz_transform_rect(fz_unit_rect, m);
					pdf_annot *annot = pdf_create_annot(ctx, page, PDF_ANNOT_STAMP);
					fz_try(ctx)
					{
						res = pdf_new_dict(ctx, doc, 1);
						pdf_dict_puts(ctx, pdf_dict_put_dict(ctx, res, PDF_NAME(XObject), 1), "Im", ref);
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
					pdf_dict_puts(ctx, xobj, name, ref);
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
		if (text_refs)
			for (i = 0; i < count; i++)
				pdf_drop_obj(ctx, text_refs[i]);
		fz_free(ctx, text_refs);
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
