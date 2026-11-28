#ifndef GERBV_NODE_CONFIG_H
#define GERBV_NODE_CONFIG_H

#define VERSION "2.10.0-hqpcb-lite"
#define PACKAGE "gerbv"
#define PACKAGE_BUGREPORT ""
#define PACKAGE_NAME "gerbv"
#define PACKAGE_STRING "gerbv 2.10.0-hqpcb-lite"
#define PACKAGE_TARNAME "gerbv"
#define PACKAGE_VERSION "2.10.0-hqpcb-lite"

#define HAVE_CONFIG_H 1
#define HAVE_STRING_H 1
#define HAVE_STDLIB_H 1
#define HAVE_UNISTD_H 1
#define HAVE_LIBGEN_H 1

/* headless: no gettext catalog */
#undef ENABLE_NLS
#define gettext(str) (str)
#define dgettext(d, str) (str)
#define dcgettext(d, str, c) (str)
#define ngettext(a, b, n) ((n) == 1 ? (a) : (b))
#define gettext_noop(str) (str)

/* Prefer GDK stubs over cairo in public header */
#define RENDER_USING_GDK 1

#ifndef DEBUG
#define DEBUG 0
#endif

#endif

