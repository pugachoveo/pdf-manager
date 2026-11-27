/*
 * Shared helpers for the native PDF operations (ops.c, rasterize.c).
 *
 * The operations are written in C because MuPDF reports errors with setjmp/longjmp
 * (fz_try/fz_catch), which must not unwind through Rust frames. Every operation
 * creates its own MuPDF context, catches all errors and reports them as text, so
 * Rust only sees plain return codes.
 *
 * Return codes: PM_OK, PM_ERROR (message in `err`), PM_CANCELLED.
 * `progress(opaque, done, total)` is called as work advances; returning non-zero
 * cancels the operation.
 */
#ifndef PM_COMMON_H
#define PM_COMMON_H

#include "mupdf/fitz.h"
#include "mupdf/pdf.h"

#include <math.h>
#include <stdio.h>
#include <string.h>

#define PM_OK 0
#define PM_ERROR 1
#define PM_CANCELLED 2

typedef int (*pm_progress_fn)(void *opaque, int done, int total);

static void set_err(char *err, size_t errlen, const char *msg)
{
	if (err && errlen)
		snprintf(err, errlen, "%s", msg ? msg : "unknown error");
}

static fz_context *new_ctx(char *err, size_t errlen)
{
	fz_context *ctx = fz_new_context(NULL, NULL, FZ_STORE_DEFAULT);
	if (!ctx)
	{
		set_err(err, errlen, "cannot create MuPDF context");
		return NULL;
	}
	fz_try(ctx)
		fz_register_document_handlers(ctx);
	fz_catch(ctx)
	{
		set_err(err, errlen, fz_caught_message(ctx));
		fz_drop_context(ctx);
		return NULL;
	}
	return ctx;
}

static pdf_write_options compact_write_options(void)
{
	pdf_write_options opts = pdf_default_write_options;
	opts.do_garbage = 3; /* drop unused objects, renumber, merge duplicates */
	opts.do_compress = 1;
	opts.do_compress_images = 1;
	opts.do_compress_fonts = 1;
	opts.do_use_objstms = 1;
	return opts;
}

static int cancelled(pm_progress_fn progress, void *opaque, int done, int total)
{
	return progress && progress(opaque, done, total);
}

#endif
