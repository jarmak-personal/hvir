#ifndef HVIR_GHOSTTY_EMBED_H
#define HVIR_GHOSTTY_EMBED_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
/* Pinned full-core hooks, separate from stable libghostty-vt. Local pointers/FDs
 * belong to this process; M4 must transfer real OS rights across processes. */
#define HVIR_GHOSTTY_EMBED_ABI 13u
typedef uint32_t (*hvir_ghostty_embed_abi_fn)(void);
typedef bool (*hvir_ghostty_feed_pause_fn)(void *);
/* Generic native config values; never arbitrary configuration text. */
typedef struct {
  const char *const *families;
  size_t family_count;
  double font_size_pixels;
  uint32_t cursor_shape, cursor_blink;
  bool ligatures, light;
  uint32_t colors[22];
} hvir_ghostty_appearance;
typedef struct {
  uint32_t kind, width, height, fourcc, plane_count, premultiplied, color_space, origin, screen;
  uint64_t modifier, stream, geometry, mutation;
  void *surface;
  int32_t fds[4];
  uint32_t strides[4], offsets[4];
  const uint8_t *pixels;
  size_t pixel_bytes;
} hvir_ghostty_external_frame;
typedef struct {
  const uint8_t *gl_vendor; size_t gl_vendor_len;
  const uint8_t *gl_renderer; size_t gl_renderer_len;
  const uint8_t *gl_version; size_t gl_version_len;
  const uint8_t *egl_vendor; size_t egl_vendor_len;
  const uint8_t *egl_version; size_t egl_version_len;
  void *egl_display; /* borrowed for this process-local callback only, never IPC */
} hvir_ghostty_renderer_info;
/* Generic terminal-only event, independent of app keymaps and native windows. */
typedef struct {
  uint32_t kind, key, mods, consumed_mods, action, unshifted_codepoint, option_as_alt, encoding_fallback;
  uint32_t composing, focused, precision, has_button, button;
  uint32_t selection_enabled, selection_screen;
  uint64_t selection_geometry;
  double x, y, delta_x, delta_y;
  const uint8_t *text;
  size_t text_len;
} hvir_ghostty_input_event;
typedef struct {
  bool captured; double x, y, width, height; size_t required_capacity;
  bool has_selection, link_candidate;
  uint32_t selection_result;
  uint64_t selection_serial;
} hvir_ghostty_input_result;
/* Query coordinates are observations; only query-owned opaque IDs authenticate. */
typedef struct {
  uint64_t occurrence, index;
  uint32_t screen, row, column, end_row, end_column;
} hvir_ghostty_query_match;
typedef struct {
  uint64_t query, revision, count;
  uint32_t status; /* 0 running, 1 source feed required, 2 caught up */
  bool stale;
  size_t work, visited;
} hvir_ghostty_query_status;
typedef struct { bool stale; uint64_t revision, count; size_t length; } hvir_ghostty_query_page_result;
typedef struct {
  uint64_t boundary;
  uint32_t screen, row, column;
  bool stale;
} hvir_ghostty_boundary;
typedef struct {
  bool stale, has_selection;
  uint32_t screen, column;
  uint64_t selection_serial, geometry, mutation, cursor;
  bool done, has_clicked_offset;
  size_t visited, work, written;
  uint64_t clicked_offset;
  uint32_t resolution_kind;
  bool resolved, revealed;
  hvir_ghostty_query_match match;
  hvir_ghostty_boundary boundary;
  uint64_t effect_serial_cutoff;
} hvir_ghostty_selection_result;
typedef struct {
  uint32_t screen, row, column;
  uint64_t sequence, mutation, geometry;
} hvir_ghostty_link_current_result;
typedef struct {
  uint32_t kind, action, screen, row, column;
  uint64_t sequence, serial, boundary;
  const uint8_t *data; size_t data_len;
  const uint8_t *extra; size_t extra_len;
} hvir_ghostty_external_effect;
typedef struct {
  void *userdata;
  bool (*write)(void *, const uint8_t *, size_t);
  void (*applied)(void *, uint64_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t,
                  uint32_t, uint32_t, uint32_t, uint32_t, double);
  void (*failed)(void *, uint32_t);
  size_t scrollback_limit;
  bool (*effect)(void *, const hvir_ghostty_external_effect *);
  void (*health)(void *, uint32_t);
  bool (*frame)(void *, const hvir_ghostty_external_frame *);
  size_t pixel_export_limit; /* zero disables external CPU export */
  uint32_t presentation_mode; /* 0 auto, 1 pixels before the first export */
  void (*renderer_info)(void *, const hvir_ghostty_renderer_info *);
  bool (*input)(void *, uint32_t origin, const uint8_t *, size_t);
  void (*mutation_applied)(void *, uint64_t);
  void (*feed_applied)(void *, uint64_t);
  void (*frame_retired)(void *, uint64_t, uint32_t);
} hvir_ghostty_external_config;
#endif
