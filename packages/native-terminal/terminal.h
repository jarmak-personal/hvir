#ifndef HVIR_NATIVE_TERMINAL_H
#define HVIR_NATIVE_TERMINAL_H
#include <stddef.h>
#include <stdint.h>
#include <stdbool.h>
/* Blocking native operations belong to one designated caller thread, never a UI loop.
 * Callback queues have an independent lock. Encoded input and replies are raw bytes. */
typedef struct hvir_terminal_host hvir_terminal_host;
typedef uint64_t hvir_terminal_id;
typedef enum {
  HVIR_OK = 0,
  HVIR_INVALID,
  HVIR_WRONG_THREAD,
  HVIR_CLOSED,
  HVIR_FAILED,
  HVIR_BOUND,
  HVIR_BUSY,
  HVIR_NOMEM,
  HVIR_TIMEOUT,
  HVIR_PRESENTATION
} hvir_terminal_result;
#define HVIR_TERMINAL_FEED_MAX 65536u
#define HVIR_TERMINAL_REPLY_MAX 65536u
#define HVIR_TERMINAL_TEXT_MAX 1048576u
#define HVIR_TERMINAL_SELECTION_CHUNK 65536u
#define HVIR_TERMINAL_SELECTION_VISITS 8192u
/* Packed image arithmetic follows the existing backing-dimension envelope.
 * This is not an aggregate allocation or process-memory budget. */
#define HVIR_TERMINAL_PIXEL_DIMENSION_MAX 8192u
#define HVIR_TERMINAL_PIXEL_MAX (HVIR_TERMINAL_PIXEL_DIMENSION_MAX * HVIR_TERMINAL_PIXEL_DIMENSION_MAX * 4u)
static inline bool hvir_terminal_packed_pixel_bytes(uint32_t width, uint32_t height,
                                                    size_t *bytes) {
  if (!width || !height || width > HVIR_TERMINAL_PIXEL_DIMENSION_MAX ||
      height > HVIR_TERMINAL_PIXEL_DIMENSION_MAX ||
      height > SIZE_MAX / ((size_t)width * 4)) return false;
  *bytes = (size_t)width * 4 * height;
  return true;
}
#define HVIR_TERMINAL_INFO_MAX 256u
#define HVIR_TERMINAL_INPUT_SMALL_MAX 65536u
#define HVIR_TERMINAL_INPUT_WHEEL_MAX (20u * 1024u * 1024u)
typedef struct {
  bool available;
  char gl_vendor[HVIR_TERMINAL_INFO_MAX], gl_renderer[HVIR_TERMINAL_INFO_MAX];
  char gl_version[HVIR_TERMINAL_INFO_MAX], egl_vendor[HVIR_TERMINAL_INFO_MAX];
  char egl_version[HVIR_TERMINAL_INFO_MAX], render_node[HVIR_TERMINAL_INFO_MAX];
  uint64_t pixel_frames, dma_buf_frames;
} hvir_terminal_renderer_info;
typedef struct {
  uint32_t kind, action, screen, row, column;
  uint64_t sequence, event_serial, boundary;
  size_t length, extra_length;
  uint32_t truncated; /* accepted payloads are complete; malformed/oversized are refused */
  uint8_t data[65536], extra[65536];
} hvir_terminal_event;
typedef struct { uint64_t dropped_effects, semantic_generation; size_t queued_bytes; } hvir_terminal_effect_status;
hvir_terminal_result hvir_terminal_effects_status(hvir_terminal_host *, hvir_terminal_id, hvir_terminal_effect_status *);
typedef struct {
  uint32_t row, column, screen;
  uint64_t sequence, mutation, geometry;
} hvir_terminal_link_query;
hvir_terminal_result hvir_terminal_link(hvir_terminal_host *, hvir_terminal_id,
  const hvir_terminal_link_query *, uint8_t *, size_t, size_t *);
/* width/height are physical pixels; native metrics determine columns/rows. */
typedef struct {
  uint64_t serial;
  double backing_scale; /* actual native-applied isotropic scale, bounded 1..4 */
  uint32_t columns, rows, width, height;
  uint32_t cell_width, cell_height, content_width, content_height, padding_left, padding_top;
} hvir_terminal_geometry;
typedef struct {
  uint64_t applied_sequence, reply_sequence, frame_copies, geometry_failure_serial;
  uint64_t io_applied_mutation, io_applied_sequence;
  uint64_t applied_appearance_serial, appearance_failure_serial;
  uint32_t input_failure;
  size_t queued_reply_bytes;
  uint32_t failure, closing;
  uint32_t renderer_health;      /* upstream state: 0 healthy, 1 unhealthy; not frame proof */
  uint32_t presentation_failure; /* acquisition error; parser remains usable */
  hvir_terminal_geometry geometry;
} hvir_terminal_status;
typedef struct {
  uint64_t lease, stream_sequence, geometry_serial, snapshot_mutation;
  uint32_t screen; /* actual terminal screen at this render snapshot:0 primary,1 alternate */
  uint32_t kind; /* 1 IOSurface, 2 DMA-BUF, 3 owned RGBA pixels */
  uint32_t width, height, fourcc, plane_count;
  uint32_t premultiplied, color_space, origin; /* colors:1 sRGB,2 P3; origins:1 top,2 bottom */
  uint64_t modifier;
  void *surface; /* process-local retained IOSurface; never serialize pointer bytes */
  int32_t fds[4];
  uint32_t strides[4], offsets[4];
  uint64_t sizes[4];
  const uint8_t *pixels;
  size_t pixel_bytes;
} hvir_terminal_frame;
/* NULL display selects upstream's surfaceless EGL default on Linux. Optional display
 * is process-local, borrowed, configured before any surface, and outlives the host. */
hvir_terminal_result hvir_terminal_open(const char *library, void *display,
                                        hvir_terminal_host **out);
/* Linux-owned explicit display; NULL node retains the default surfaceless path.
 * mode0 prefers native export; mode1 starts pixels before the first frame. */
hvir_terminal_result hvir_terminal_open_linux(const char *library, const char *render_node,
                                              uint32_t mode, hvir_terminal_host **out);
hvir_terminal_result hvir_terminal_presentation_mode(hvir_terminal_host *, hvir_terminal_id,
                                                     uint32_t mode);
hvir_terminal_result hvir_terminal_renderer_info_get(hvir_terminal_host *, hvir_terminal_id,
                                                     hvir_terminal_renderer_info *out);
/* Starts construction and initial geometry without waiting for its acknowledgement.
 * The caller owns the returned state immediately and polls inspect before PTY spawn. */
hvir_terminal_result hvir_terminal_create_begin(hvir_terminal_host *, uint32_t width,
                                                uint32_t height, hvir_terminal_id *out);
hvir_terminal_result hvir_terminal_create(hvir_terminal_host *, uint32_t width, uint32_t height,
                                          hvir_terminal_id *out);
hvir_terminal_result hvir_terminal_feed(hvir_terminal_host *, hvir_terminal_id, uint64_t sequence,
                                        const uint8_t *, size_t);
/* An accepted prefix is strictly positive. Drain its IO replies and effects
 * before submitting the remaining bytes with the next sequence. */
hvir_terminal_result hvir_terminal_feed_prefix(hvir_terminal_host *, hvir_terminal_id,
  uint64_t sequence, const uint8_t *, size_t length, size_t *consumed);
hvir_terminal_result hvir_terminal_drain(hvir_terminal_host *, hvir_terminal_id, uint8_t *,
                                         size_t capacity, size_t *written);
hvir_terminal_result hvir_terminal_next_event(hvir_terminal_host *, hvir_terminal_id,
                                              hvir_terminal_event *);
hvir_terminal_result hvir_terminal_read(hvir_terminal_host *, hvir_terminal_id, uint8_t *,
                                        size_t capacity, size_t *written);
hvir_terminal_result hvir_terminal_resize(hvir_terminal_host *, hvir_terminal_id, uint64_t serial,
                                          uint32_t width, uint32_t height);
/* The same Surface applies scale and physical size before its serial is acknowledged.
 * PRESENTATION leaves prior acknowledged geometry and parser state available. */
hvir_terminal_result hvir_terminal_resize_scaled(hvir_terminal_host *, hvir_terminal_id,
                                                 uint64_t serial, uint32_t width,
                                                 uint32_t height, double backing_scale);
/* CSS family stack is bounded UTF8 data, never config syntax. Font size is CSS
 * pixels; cursor shape:block0,bar1,underline2,hollow3; blink:terminal0,on1,off2. */
typedef struct {
  const char *font_family;
  double font_size;
  uint32_t cursor_shape, cursor_blink;
  bool ligatures, light;
  uint32_t colors[22]; /* background,foreground,cursor,text,selection bg/fg,ANSI16 */
} hvir_terminal_appearance;
/* Success enqueues; inspect's exact applied serial certifies the IO config fence.
 * Typography still requires a fresh applied resize before PTY size notification. */
hvir_terminal_result hvir_terminal_appearance_set(hvir_terminal_host *, hvir_terminal_id,
  uint64_t serial, const hvir_terminal_appearance *, uint64_t *requested_mutation);
hvir_terminal_result hvir_terminal_visibility(hvir_terminal_host *, hvir_terminal_id, uint32_t visible);
hvir_terminal_result hvir_terminal_inspect(hvir_terminal_host *, hvir_terminal_id,
                                           hvir_terminal_status *);
/* Terminal-only input. Text is UTF8; NUL is accepted only by paste sanitization.
 * Pointer coordinates are CSS; wheel deltas are CSS pixels when precise, ticks
 * otherwise, positive down/right. Option-as-Alt: false0,true1,left2,right3. */
typedef enum { HVIR_INPUT_KEY = 1, HVIR_INPUT_PASTE, HVIR_INPUT_PREEDIT,
  HVIR_INPUT_FOCUS, HVIR_INPUT_POINTER, HVIR_INPUT_WHEEL, HVIR_INPUT_CARET } hvir_terminal_input_kind;
typedef struct {
  uint32_t kind, key, modifiers, consumed_modifiers, action, unshifted_codepoint, option_as_alt, encoding_fallback;
  bool composing, focused, precision, has_button;
  uint32_t button;
  bool selection_enabled;
  uint32_t selection_screen;
  uint64_t selection_geometry;
  double x, y, delta_x, delta_y;
  const uint8_t *text;
  size_t text_length;
} hvir_terminal_input_event;
typedef struct {
  uint8_t *data;
  size_t length, capacity; /* reserved C result allocation, not measured process RSS */
  uint32_t source; /*1 user,2 terminal-response/control; never parser FIFO capture */
  uint64_t requested_mutation, geometry_serial;
  bool captured, has_caret;
  bool has_selection, link_candidate;
  uint32_t selection_result;
  uint64_t selection_serial;
  double caret_x, caret_y, caret_width, caret_height;
} hvir_terminal_input_result;
/* One synchronous owned result, one later physical write. A failed operation may
 * already have changed native state; its serial is not replay authorization.
 * Caret is query-only and BUSY until all previously requested IO effects apply. */
hvir_terminal_result hvir_terminal_input(hvir_terminal_host *, hvir_terminal_id,
  const hvir_terminal_input_event *, bool read_only, hvir_terminal_input_result *);
void hvir_terminal_input_result_free(hvir_terminal_input_result *);
typedef enum { HVIR_SELECTION_STATE = 0, HVIR_SELECTION_ALL, HVIR_SELECTION_CLEAR,
  HVIR_SELECTION_TERMINAL_CLEAR, HVIR_SELECTION_RESET } hvir_terminal_selection_action;
typedef struct { uint32_t screen; uint64_t geometry_serial; } hvir_terminal_selection_context;
/* Query coordinates are observations; only query-owned opaque IDs authenticate. */
typedef struct {
  uint64_t occurrence, index;
  uint32_t screen, row, column, end_row, end_column;
} hvir_terminal_query_match;
typedef struct {
  uint64_t query, revision, count;
  uint32_t status; /* 0 running, 1 source feed required, 2 caught up */
  bool stale;
  size_t work, visited;
} hvir_terminal_query_status;
typedef struct { bool stale; uint64_t revision, count; size_t length; } hvir_terminal_query_page_result;
typedef struct {
  uint64_t boundary;
  uint32_t screen, row, column;
  bool stale;
} hvir_terminal_boundary;
typedef struct {
  bool stale, has_selection;
  uint32_t screen, column;
  uint64_t selection_serial, geometry_serial, requested_mutation, cursor;
  bool done, has_clicked_offset;
  size_t visited, work, length;
  uint64_t clicked_offset;
  uint32_t resolution_kind; /* 0 ordinary read, 1 match, 2 semantic location */
  bool resolved, revealed;
  hvir_terminal_query_match match;
  hvir_terminal_boundary boundary;
  uint64_t effect_serial_cutoff;
} hvir_terminal_selection_result;
hvir_terminal_result hvir_terminal_selection(hvir_terminal_host *, hvir_terminal_id,
  uint32_t action, const hvir_terminal_selection_context *, hvir_terminal_selection_result *);
hvir_terminal_result hvir_terminal_extract_begin(hvir_terminal_host *, hvir_terminal_id,
  uint64_t selection_serial, const hvir_terminal_selection_context *, hvir_terminal_selection_result *);
hvir_terminal_result hvir_terminal_extract_next(hvir_terminal_host *, hvir_terminal_id,
  uint64_t cursor, uint8_t *, size_t, hvir_terminal_selection_result *);
hvir_terminal_result hvir_terminal_extract_finish(hvir_terminal_host *, hvir_terminal_id,
  uint64_t cursor, hvir_terminal_selection_result *);
hvir_terminal_result hvir_terminal_extract_close(hvir_terminal_host *, hvir_terminal_id, uint64_t cursor);
hvir_terminal_result hvir_terminal_link_current(hvir_terminal_host *, hvir_terminal_id,
  double x, double y, const hvir_terminal_selection_context *, hvir_terminal_link_query *, uint8_t *, size_t, size_t *);
hvir_terminal_result hvir_terminal_link_row_begin(hvir_terminal_host *, hvir_terminal_id,
  double x, double y, const hvir_terminal_selection_context *, hvir_terminal_selection_result *,
  hvir_terminal_link_query *, uint8_t *, size_t, size_t *);
#define HVIR_TERMINAL_QUERY_PAGE 128u
hvir_terminal_result hvir_terminal_query_context(hvir_terminal_host *, hvir_terminal_id,
  uint32_t *screen, uint64_t *geometry_serial);
hvir_terminal_result hvir_terminal_query_begin(hvir_terminal_host *, hvir_terminal_id,
  const uint8_t *, size_t, bool, uint64_t *);
hvir_terminal_result hvir_terminal_query_step(hvir_terminal_host *, hvir_terminal_id,
  uint64_t, hvir_terminal_query_status *);
hvir_terminal_result hvir_terminal_query_page(hvir_terminal_host *, hvir_terminal_id,
  uint64_t, uint64_t revision, size_t offset, hvir_terminal_query_match *, size_t,
  hvir_terminal_query_page_result *);
hvir_terminal_result hvir_terminal_query_resolve_begin(hvir_terminal_host *, hvir_terminal_id,
  uint64_t query, uint64_t occurrence, bool reveal, const hvir_terminal_selection_context *,
  hvir_terminal_selection_result *);
hvir_terminal_result hvir_terminal_query_clear_reveal(hvir_terminal_host *, hvir_terminal_id, uint64_t);
hvir_terminal_result hvir_terminal_query_close(hvir_terminal_host *, hvir_terminal_id, uint64_t);
/* kind1 match(query+occurrence); kind2 semantic(start+optional end0=current end). */
hvir_terminal_result hvir_terminal_range_begin(hvir_terminal_host *, hvir_terminal_id,
  uint32_t kind, uint64_t first, uint64_t second, const hvir_terminal_selection_context *,
  hvir_terminal_selection_result *);
hvir_terminal_result hvir_terminal_boundary_capture_end(hvir_terminal_host *, hvir_terminal_id,
  const hvir_terminal_selection_context *, hvir_terminal_boundary *);
hvir_terminal_result hvir_terminal_boundary_resolve_begin(hvir_terminal_host *, hvir_terminal_id,
  uint64_t, bool reveal, const hvir_terminal_selection_context *, hvir_terminal_selection_result *);
hvir_terminal_result hvir_terminal_boundary_close(hvir_terminal_host *, hvir_terminal_id, uint64_t);
/* Encode a Unicode text/key event using current native modes. key is a Ghostty key
 * enum from the pinned header; modifiers/action stay at this private native edge. */
hvir_terminal_result hvir_terminal_key(hvir_terminal_host *, hvir_terminal_id, uint32_t key,
                                       uint32_t modifiers, uint32_t action, const char *text,
                                       uint8_t *, size_t capacity, size_t *written);
hvir_terminal_result hvir_terminal_take_frame(hvir_terminal_host *, hvir_terminal_id,
                                              hvir_terminal_frame *);
/* Explicit compatibility copy of one held IOSurface or owned Linux pixel frame.
 * Packed BGRA rows; preserves lease and source color/alpha/origin.
 * Never performed by ordinary frame acquisition or release. */
hvir_terminal_result hvir_terminal_copy_frame(hvir_terminal_host *, hvir_terminal_id,
                                              uint64_t lease, uint8_t *out, size_t capacity,
                                              size_t *written, uint32_t *stride);
typedef enum {
  HVIR_FRAME_RETIRE_PENDING = 1,
  HVIR_FRAME_RETIRE_RETIRED = 2,
  HVIR_FRAME_RETIRE_FAILED = 3,
  HVIR_FRAME_RETIRE_ACTOR_ENDED = 4
} hvir_terminal_frame_retirement_status;
/* OK records a request, not a GPU fence. Only RETIRED proves same-actor
 * retirement; ACTOR_ENDED permits cleanup after joined Surface destruction. */
hvir_terminal_result hvir_terminal_retire_frame_begin(hvir_terminal_host *, hvir_terminal_id,
                                                      uint64_t lease, uint64_t *out_request);
hvir_terminal_result hvir_terminal_retire_frame_status(hvir_terminal_host *, hvir_terminal_id,
                                                       uint64_t lease, uint64_t request,
                                                       uint32_t *out_status);
/* PRESENTATION means the resource was released but rearming drawing failed.
 * Parser state remains usable; duplicate release remains harmless. A requested
 * retirement remains BUSY until exact RETIRED or joined ACTOR_ENDED cleanup. */
hvir_terminal_result hvir_terminal_release_frame(hvir_terminal_host *, hvir_terminal_id,
                                                 uint64_t lease);
/* Destroy revokes admission immediately. BUSY retains state until its outstanding
 * resource is released; inspect/release/destroy remain valid during retirement. */
hvir_terminal_result hvir_terminal_destroy(hvir_terminal_host *, hvir_terminal_id);
/* Fails busy while a state/resource remains. Frees host/app, never dlcloses initialized Ghostty. */
hvir_terminal_result hvir_terminal_close(hvir_terminal_host *);
#endif
