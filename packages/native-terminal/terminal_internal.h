#ifndef HVIR_TERMINAL_INTERNAL_H
#define HVIR_TERMINAL_INTERNAL_H
#include "terminal.h"
#include "hvir_ghostty_embed.h"
#include "ghostty.h"
#include "linux_display.h"
#include <pthread.h>
/* One application host caller; IO/render callbacks use only events, never caller
 * admission locks. The byte FIFO is bounded independently of native mailboxes. */
typedef struct terminal_state terminal_state;
typedef struct {
  uint32_t kind, action, screen, row, column;
  uint64_t sequence, event_serial, boundary;
  size_t length, extra_length;
  uint8_t *data;
} queued_effect;
struct terminal_state {
  terminal_state *next;
  struct hvir_terminal_host *host;
  uint64_t io_applied_sequence;
  uint64_t id, applied_sequence, reply_sequence, requested_geometry, frame_copies, geometry_failure_serial;
  ghostty_surface_t surface;
  hvir_terminal_geometry geometry;
  uint8_t replies[HVIR_TERMINAL_REPLY_MAX];
  size_t reply_start, reply_count;
  uint32_t failure, presentation_failure, renderer_health;
  bool closing;
  queued_effect events[128];
  queued_effect latest[3];
  bool latest_pending[3];
  size_t effect_bytes;
  uint64_t dropped_effects, semantic_generation;
  size_t event_start, event_count;
  hvir_terminal_frame frame;
  bool frame_available, frame_taken;
  uint64_t last_released;
  uint64_t retirement_lease, retirement_request;
  uint32_t retirement_status;
  bool retirement_requested, surface_ended;
  hvir_terminal_renderer_info renderer_info;
  uint64_t requested_mutation, io_applied_mutation;
  uint32_t input_failure;
  uint64_t appearance_serial, appearance_mutation, appearance_failure_serial;
  char appearance_font_family[1025];
  double appearance_font_size;
  bool appearance_ligatures;
  struct hvir_input_capture *input_capture;
};
struct hvir_terminal_host {
  pthread_t caller;
  pthread_mutex_t events;
  pthread_cond_t changed;
  void (*frame_ready_notify)(void *);
  void *frame_ready_data;
  terminal_state *states;
  ghostty_app_t app;
  void *display;
  hvir_linux_display *owned_display;
  uint32_t initial_presentation_mode;
  bool closing;
  uint64_t next_id, next_lease, next_cursor;
  uint64_t next_retirement_request;
  int (*init)(uintptr_t, char **);
  ghostty_config_t (*config_new)(void);
  void (*config_free)(ghostty_config_t);
  void (*config_finalize)(ghostty_config_t);
  ghostty_app_t (*app_new)(const ghostty_runtime_config_s *, ghostty_config_t);
  void (*app_free)(ghostty_app_t);
  void (*app_tick)(ghostty_app_t);
  void (*surface_free)(ghostty_surface_t);
  ghostty_surface_t (*external_new)(ghostty_app_t, void *, const hvir_ghostty_external_config *,
                                    uint32_t, uint32_t);
  bool (*external_input_capacity)(ghostty_surface_t, const hvir_ghostty_input_event *, bool, size_t *);
  uint32_t (*external_input)(ghostty_surface_t, const hvir_ghostty_input_event *, uint64_t, bool, size_t, hvir_ghostty_input_result *);
  bool (*external_feed)(ghostty_surface_t, const uint8_t *, size_t, uint64_t);
  bool (*external_feed_prefix)(ghostty_surface_t, const uint8_t *, size_t, uint64_t,
                               hvir_ghostty_feed_pause_fn, void *, size_t *);
  bool (*external_frame_release)(ghostty_surface_t);
  bool (*external_frame_retire)(ghostty_surface_t, uint64_t);
  bool (*external_presentation_mode)(ghostty_surface_t, uint32_t);
  bool (*external_appearance)(ghostty_surface_t, const hvir_ghostty_appearance *, bool, uint64_t);
  bool (*external_resize)(ghostty_surface_t, uint32_t, uint32_t, uint64_t, double);
  void (*surface_visibility)(ghostty_surface_t, bool);
  uint32_t (*external_link)(ghostty_surface_t, uint32_t, uint32_t, uint32_t, uint64_t, uint64_t, uint64_t, uint8_t *, size_t, size_t *);
  uint32_t (*external_selection)(ghostty_surface_t, uint32_t, uint32_t, uint64_t, uint64_t, hvir_ghostty_selection_result *);
  uint32_t (*external_extract_begin)(ghostty_surface_t, uint64_t, uint32_t, uint64_t, uint64_t, bool, double, double, hvir_ghostty_selection_result *);
  uint32_t (*external_link_row_begin)(ghostty_surface_t, double, double, uint32_t, uint64_t, uint64_t, hvir_ghostty_selection_result *, hvir_ghostty_link_current_result *, uint8_t *, size_t, size_t *);
  uint32_t (*external_extract_next)(ghostty_surface_t, uint64_t, uint8_t *, size_t, size_t, hvir_ghostty_selection_result *);
  uint32_t (*external_extract_finish)(ghostty_surface_t, uint64_t, uint64_t, hvir_ghostty_selection_result *);
  void (*external_extract_close)(ghostty_surface_t, uint64_t);
  uint32_t (*external_link_current)(ghostty_surface_t, double, double, uint32_t, uint64_t, uint8_t *, size_t, size_t *, hvir_ghostty_link_current_result *);
  uint32_t (*external_query_context)(ghostty_surface_t, uint32_t *, uint64_t *);
  uint32_t (*external_query_begin)(ghostty_surface_t, const uint8_t *, size_t, bool, uint64_t *);
  uint32_t (*external_query_step)(ghostty_surface_t, uint64_t, size_t, hvir_ghostty_query_status *);
  uint32_t (*external_query_page)(ghostty_surface_t, uint64_t, uint64_t, size_t,
    hvir_ghostty_query_match *, size_t, hvir_ghostty_query_page_result *);
  uint32_t (*external_query_resolve_begin)(ghostty_surface_t, uint64_t, uint64_t, bool,
    uint32_t, uint64_t, uint64_t, hvir_ghostty_selection_result *);
  uint32_t (*external_query_clear_reveal)(ghostty_surface_t, uint64_t);
  uint32_t (*external_query_close)(ghostty_surface_t, uint64_t);
  uint32_t (*external_range_begin)(ghostty_surface_t, uint32_t, uint64_t, uint64_t,
    uint32_t, uint64_t, uint64_t, hvir_ghostty_selection_result *);
  uint32_t (*external_boundary_capture_end)(ghostty_surface_t, uint32_t, uint64_t, hvir_ghostty_boundary *);
  uint32_t (*external_boundary_resolve_begin)(ghostty_surface_t, uint64_t, bool,
    uint32_t, uint64_t, uint64_t, hvir_ghostty_selection_result *);
  uint32_t (*external_boundary_close)(ghostty_surface_t, uint64_t);
  bool (*external_read)(ghostty_surface_t, uint8_t *, size_t, size_t *);
  bool (*external_key)(ghostty_surface_t, int, uint32_t, int, const uint8_t *, size_t, uint8_t *,
                       size_t, size_t *);
};

hvir_terminal_result hvir_internal_owner(hvir_terminal_host *);
void hvir_internal_set_frame_ready(hvir_terminal_host *, void (*notify)(void *), void *data);
terminal_state *hvir_internal_lookup(hvir_terminal_host *, uint64_t);
hvir_terminal_result hvir_internal_state(hvir_terminal_host *, uint64_t, terminal_state **, bool);
bool hvir_internal_input(void *, uint32_t, const uint8_t *, size_t);
void hvir_internal_mutation_applied(void *, uint64_t);
bool hvir_internal_effect(void *, const hvir_ghostty_external_effect *);
bool hvir_internal_effects_need_drain(void *);
void hvir_internal_clear_effects(terminal_state *);
void hvir_internal_selection_value(const hvir_ghostty_selection_result *, hvir_terminal_selection_result *);
#endif
