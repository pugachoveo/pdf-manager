#include "encoder.h"

typedef void *backing_store_ptr;
#include "jmemcust.h"

static fz_context *jpeg_ctx(j_common_ptr cinfo)
{
	return (fz_context *)(GET_CUST_MEM_DATA(cinfo)->priv);
}

static void *pm_jpeg_alloc(j_common_ptr cinfo, size_t size)
{
	return fz_malloc_no_throw(jpeg_ctx(cinfo), size);
}

static void pm_jpeg_free(j_common_ptr cinfo, void *object, size_t size)
{
	(void)size;
	fz_free(jpeg_ctx(cinfo), object);
}

static void pm_jpeg_error_exit(j_common_ptr cinfo)
{
	char msg[JMSG_LENGTH_MAX];
	cinfo->err->format_message(cinfo, msg);
	fz_throw(jpeg_ctx(cinfo), FZ_ERROR_LIBRARY, "jpeg error: %s", msg);
}

static void pm_dest_init(j_compress_ptr cinfo)
{
	pm_jpeg_dest *d = (pm_jpeg_dest *)cinfo->dest;
	d->pub.next_output_byte = d->chunk;
	d->pub.free_in_buffer = sizeof d->chunk;
}

static boolean pm_dest_empty(j_compress_ptr cinfo)
{
	pm_jpeg_dest *d = (pm_jpeg_dest *)cinfo->dest;
	fz_append_data(d->ctx, d->buf, d->chunk, sizeof d->chunk);
	d->pub.next_output_byte = d->chunk;
	d->pub.free_in_buffer = sizeof d->chunk;
	return TRUE;
}

static void pm_dest_term(j_compress_ptr cinfo)
{
	pm_jpeg_dest *d = (pm_jpeg_dest *)cinfo->dest;
	fz_append_data(d->ctx, d->buf, d->chunk, sizeof d->chunk - d->pub.free_in_buffer);
}

void pm_encoder_begin(fz_context *ctx, pm_encoder *e, int w, int h, int n, int dpi, int quality)
{
	e->is_jpeg = quality > 0;
	e->invert = e->is_jpeg && n == 4;
	e->buf = fz_new_buffer(ctx, 1 << 20);
	if (!e->is_jpeg)
	{
		e->buf_out = fz_new_output_with_buffer(ctx, e->buf);
		e->deflate_out = fz_new_deflate_output(ctx, e->buf_out, 6, 0);
		return;
	}
	if (w > PM_JPEG_MAX_DIM || h > PM_JPEG_MAX_DIM)
		fz_throw(ctx, FZ_ERROR_ARGUMENT, "image is %d x %d px; JPEG allows at most %d px per side", w, h, PM_JPEG_MAX_DIM);

	e->cinfo.err = jpeg_std_error(&e->jerr);
	e->jerr.error_exit = pm_jpeg_error_exit;
	{
		jpeg_cust_mem_data *mem = fz_malloc_struct(ctx, jpeg_cust_mem_data);
		if (!jpeg_cust_mem_init(mem, (void *)ctx, NULL, NULL, NULL,
				pm_jpeg_alloc, pm_jpeg_free, pm_jpeg_alloc, pm_jpeg_free, NULL))
		{
			fz_free(ctx, mem);
			fz_throw(ctx, FZ_ERROR_LIBRARY, "cannot initialise JPEG memory");
		}
		e->cinfo.client_data = mem;
	}
	jpeg_create_compress(&e->cinfo);
	e->jpeg_started = 1;

	e->dest.ctx = ctx;
	e->dest.buf = e->buf;
	e->dest.pub.init_destination = pm_dest_init;
	e->dest.pub.empty_output_buffer = pm_dest_empty;
	e->dest.pub.term_destination = pm_dest_term;
	e->cinfo.dest = &e->dest.pub;

	e->cinfo.image_width = w;
	e->cinfo.image_height = h;
	e->cinfo.input_components = n;
	e->cinfo.in_color_space = n == 4 ? JCS_CMYK : n == 3 ? JCS_RGB : JCS_GRAYSCALE;
	jpeg_set_defaults(&e->cinfo);
	jpeg_set_quality(&e->cinfo, quality, TRUE);
	if (dpi > 0)
	{
		e->cinfo.density_unit = 1;
		e->cinfo.X_density = dpi;
		e->cinfo.Y_density = dpi;
	}
	/* Full colour resolution (no chroma subsampling): thin coloured lines and
	 * small text stay crisp. */
	e->cinfo.comp_info[0].h_samp_factor = 1;
	e->cinfo.comp_info[0].v_samp_factor = 1;
	jpeg_start_compress(&e->cinfo, TRUE);
}

void pm_encoder_rows(fz_context *ctx, pm_encoder *e, unsigned char *samples, int rows, size_t stride, int row_bytes)
{
	int y;
	if (!e->is_jpeg)
	{
		for (y = 0; y < rows; y++)
			fz_write_data(ctx, e->deflate_out, samples + (size_t)y * stride, row_bytes);
		return;
	}
	for (y = 0; y < rows; y++)
	{
		JSAMPROW row = samples + (size_t)y * stride;
		if (e->invert)
		{
			int x;
			for (x = 0; x < row_bytes; x++)
				row[x] = 255 - row[x];
		}
		jpeg_write_scanlines(&e->cinfo, &row, 1);
	}
}

fz_buffer *pm_encoder_finish(fz_context *ctx, pm_encoder *e)
{
	fz_buffer *out;
	if (e->is_jpeg)
		jpeg_finish_compress(&e->cinfo);
	else
	{
		fz_close_output(ctx, e->deflate_out);
		fz_close_output(ctx, e->buf_out);
	}
	out = e->buf;
	e->buf = NULL;
	return out;
}

void pm_encoder_drop(fz_context *ctx, pm_encoder *e)
{
	if (e->jpeg_started)
	{
		jpeg_destroy_compress(&e->cinfo);
		fz_free(ctx, e->cinfo.client_data);
		e->cinfo.client_data = NULL;
		e->jpeg_started = 0;
	}
	fz_drop_output(ctx, e->deflate_out);
	fz_drop_output(ctx, e->buf_out);
	e->deflate_out = e->buf_out = NULL;
	fz_drop_buffer(ctx, e->buf);
	e->buf = NULL;
}

void pm_encoder_describe(fz_context *ctx, pm_encoder *e, pdf_obj *dict, int w, int h, int n)
{
	pdf_dict_put(ctx, dict, PDF_NAME(Type), PDF_NAME(XObject));
	pdf_dict_put(ctx, dict, PDF_NAME(Subtype), PDF_NAME(Image));
	pdf_dict_put_int(ctx, dict, PDF_NAME(Width), w);
	pdf_dict_put_int(ctx, dict, PDF_NAME(Height), h);
	pdf_dict_put_int(ctx, dict, PDF_NAME(BitsPerComponent), 8);
	pdf_dict_put(ctx, dict, PDF_NAME(Filter), e->is_jpeg ? PDF_NAME(DCTDecode) : PDF_NAME(FlateDecode));
	pdf_dict_del(ctx, dict, PDF_NAME(DecodeParms));
	pdf_dict_del(ctx, dict, PDF_NAME(Decode));
	if (e->invert)
	{
		pdf_obj *decode = pdf_dict_put_array(ctx, dict, PDF_NAME(Decode), 8);
		int c;
		for (c = 0; c < 4; c++)
		{
			pdf_array_push_int(ctx, decode, 1);
			pdf_array_push_int(ctx, decode, 0);
		}
	}
	(void)n;
}
