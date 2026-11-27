/*
 * Streaming image encoder: rows go in band by band, one compressed image comes
 * out (baseline JPEG via MuPDF's bundled libjpeg, or zlib/Flate). Used where a
 * picture may be too big to hold uncompressed in memory.
 */
#ifndef PM_ENCODER_H
#define PM_ENCODER_H

#include "common.h"

#include <jpeglib.h>

typedef struct
{
	struct jpeg_destination_mgr pub;
	fz_context *ctx;
	fz_buffer *buf;
	JOCTET chunk[1 << 16];
} pm_jpeg_dest;

typedef struct
{
	int is_jpeg;
	int invert; /* CMYK JPEG rows are stored inverted (Adobe convention) */
	struct jpeg_compress_struct cinfo;
	struct jpeg_error_mgr jerr;
	pm_jpeg_dest dest;
	int jpeg_started;
	fz_output *buf_out, *deflate_out;
	fz_buffer *buf;
} pm_encoder;

#define PM_JPEG_MAX_DIM 65500

/* n: 1 (gray), 3 (RGB) or 4 (CMYK). quality 1..100 = JPEG, 0 = Flate. */
void pm_encoder_begin(fz_context *ctx, pm_encoder *e, int w, int h, int n, int dpi, int quality);
/* Writes `rows` rows of `row_bytes` bytes each. Inverts CMYK rows in place for JPEG. */
void pm_encoder_rows(fz_context *ctx, pm_encoder *e, unsigned char *samples, int rows, size_t stride, int row_bytes);
/* Finishes the stream and hands over the encoded data (caller drops it). */
fz_buffer *pm_encoder_finish(fz_context *ctx, pm_encoder *e);
/* Releases everything; safe at any point, also after an error. */
void pm_encoder_drop(fz_context *ctx, pm_encoder *e);

/* Fills an image XObject dictionary for what the encoder produced. */
void pm_encoder_describe(fz_context *ctx, pm_encoder *e, pdf_obj *dict, int w, int h, int n);

/* images.c: scales down and re-encodes oversized images in place (see there). */
int pm_downsample_images(fz_context *ctx, pdf_document *doc, int target_dpi, int quality,
	pm_progress_fn progress, void *opaque);

#endif
