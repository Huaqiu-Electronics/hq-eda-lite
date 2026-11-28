#ifndef GERBV_NODE_GETTEXT_H
#define GERBV_NODE_GETTEXT_H
#define gettext(String) (String)
#define dgettext(Domain, String) (String)
#define dcgettext(Domain, String, Type) (String)
#define ngettext(Msgid1, Msgid2, N) ((N) == 1 ? (Msgid1) : (Msgid2))
#define dngettext(Domain, Msgid1, Msgid2, N) ((N) == 1 ? (Msgid1) : (Msgid2))
#define gettext_noop(String) (String)
#endif
