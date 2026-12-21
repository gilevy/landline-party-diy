#ifndef YY_INTERNAL_H
#define YY_INTERNAL_H

#include "yy_firmware.h"

yy_result yy_queue_control(yy_kit *kit, bool priority, const char *json, uint8_t kind);
void yy_media_reset(yy_kit *kit);
void yy_detach_call_audio(yy_kit *kit);
yy_result yy_media_accept_downlink(yy_kit *kit, uint32_t seq, uint32_t byte_length);
/*
 * A descriptor at or up to YY_DOWNLINK_SKIP_MAX past the expected sequence was refused and given up. The next one
 * expected is the one after it. Anything further ahead, or behind, changes nothing.
 */
#define YY_DOWNLINK_SKIP_MAX 64u
void yy_media_skip_downlink(yy_kit *kit, uint32_t seq);

/*
 * Bounded flat-object JSON scan shared by the v0 parsers (protocol.c) and the v0.2 revision 7 parser (r7.c).
 * The caller owns the field storage, so the v0 path keeps its eight-field object. No nesting, no arrays, no heap.
 */
typedef enum yy_val_kind {
  YY_VAL_NONE = 0,
  YY_VAL_STR,
  YY_VAL_U32,
  YY_VAL_BOOL,
  /* Wide scan only. */
  YY_VAL_NULL,
  /* Wide scan only: a whole number above uint32 and at most 2^53 - 1. */
  YY_VAL_U64
} yy_val_kind;

typedef struct yy_field {
  char key[32];
  yy_val_kind kind;
  bool boolean;
  uint32_t u32;
  uint64_t u64;
  char str[YY_SESSION_MAX + 1u];
} yy_field;

typedef struct yy_object {
  yy_field *fields;
  size_t count;
  bool saw_forbidden;
} yy_object;

yy_result yy_json_parse_object(const char *json, size_t len, yy_object *object, yy_field *storage, size_t cap, bool wide);
const yy_field *yy_json_find(const yy_object *object, const char *key);
bool yy_json_forbidden_key(const char *key);

#endif
