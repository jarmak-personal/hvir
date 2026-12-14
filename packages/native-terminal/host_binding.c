#define _POSIX_C_SOURCE 200809L
#include <node_api.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "host_query_binding.h"
#include "terminal_internal.h"

/* This module is loaded only by the utility's dedicated Node worker. It adds no
 * scheduler: the C facade's caller affinity remains authoritative. The wrapper
 * tracks only resources it owns, so environment finalization can settle them. */
typedef struct binding_state {
  struct binding_state *next;
  hvir_terminal_id id;
  uint64_t lease;
  uint32_t frame_width, frame_height;
} binding_state;
typedef struct {
  hvir_terminal_host *native;
  binding_state *states;
  napi_threadsafe_function frame_ready;
  bool frame_ready_cleanup_registered;
} binding_host;
static const napi_type_tag host_tag = {0x12aec5d611d7465cULL, 0xa8075df1ea285ac9ULL};

typedef enum {
  OPEN,
  CREATE,
  FEED,
  RESIZE,
  INSPECT,
  READ,
  DRAIN,
  KEY,
  EVENT,
  TAKE_FRAME,
  RELEASE_FRAME,
  DESTROY,
  CLOSE,
  VISIBILITY,
  COPY_FRAME,
  PRESENTATION_MODE,
  RENDERER_INFO,
  INPUT,
  LINK, SELECTION, EXTRACT_BEGIN, EXTRACT_NEXT, EXTRACT_FINISH, EXTRACT_CLOSE, LINK_CURRENT, LINK_ROW_BEGIN, APPEARANCE,
  RETIRE_FRAME_BEGIN, RETIRE_FRAME_STATUS
} operation;
static binding_host *host(napi_env env, napi_value value) {
  bool matches = false;
  binding_host *result = NULL;
  if (napi_check_object_type_tag(env, value, &host_tag, &matches) != napi_ok || !matches ||
      napi_unwrap(env, value, (void **)&result) != napi_ok || !result) {
    bad_argument(env);
    return NULL;
  }
  return result;
}
bool hvir_query_binding_host(napi_env env, napi_value value, hvir_terminal_host **out) {
  binding_host *owner = host(env, value);
  if (!owner) return false;
  *out = owner->native;
  return true;
}
static binding_state **state_link(binding_host *h, hvir_terminal_id id) {
  binding_state **link = &h->states;
  while (*link && (*link)->id != id)
    link = &(*link)->next;
  return link;
}
static void notify_frame_ready(void *data) {
  napi_threadsafe_function notify = data;
  if (napi_acquire_threadsafe_function(notify) != napi_ok)
    return;
  napi_status result = napi_call_threadsafe_function(notify, NULL, napi_tsfn_nonblocking);
  if (result != napi_closing)
    (void)napi_release_threadsafe_function(notify, napi_tsfn_release);
}
static void stop_frame_ready(binding_host *h) {
  if (!h->frame_ready)
    return;
  if (h->native)
    hvir_internal_set_frame_ready(h->native, NULL, NULL);
  (void)napi_release_threadsafe_function(h->frame_ready, napi_tsfn_abort);
  h->frame_ready = NULL;
}
static void cleanup_frame_ready(void *data) {
  binding_host *h = data;
  h->frame_ready_cleanup_registered = false;
  stop_frame_ready(h);
}
static napi_value subscribe_frame_ready(napi_env env, napi_callback_info info) {
  size_t count = 2;
  napi_value args[2], resource_name;
  napi_valuetype type;
  if (!checked(env, napi_get_cb_info(env, info, &count, args, NULL, NULL)))
    return NULL;
  if (count != 2 || napi_typeof(env, args[1], &type) != napi_ok || type != napi_function) {
    bad_argument(env);
    return NULL;
  }
  binding_host *h = host(env, args[0]);
  if (!h)
    return NULL;
  if (!h->native || h->frame_ready)
    return outcome(env, HVIR_INVALID);
  if (!checked(env, napi_create_string_utf8(env, "native-terminal-frame-ready", NAPI_AUTO_LENGTH,
                                           &resource_name)) ||
      !checked(env, napi_create_threadsafe_function(
          env, args[1], NULL, resource_name, 1, 1, NULL, NULL, NULL, NULL, &h->frame_ready)))
    return NULL;
  if (!checked(env, napi_unref_threadsafe_function(env, h->frame_ready)) ||
      !checked(env, napi_add_env_cleanup_hook(env, cleanup_frame_ready, h))) {
    stop_frame_ready(h);
    return NULL;
  }
  h->frame_ready_cleanup_registered = true;
  hvir_internal_set_frame_ready(h->native, notify_frame_ready, h->frame_ready);
  return outcome(env, HVIR_OK);
}
static void finalize_host(napi_env env, void *data, void *hint) {
  (void)hint;
  binding_host *h = data;
  if (h->frame_ready_cleanup_registered)
    (void)napi_remove_env_cleanup_hook(env, cleanup_frame_ready, h);
  stop_frame_ready(h);
  while (h->states) {
    binding_state *s = h->states;
    if (h->native) {
      hvir_terminal_result result = hvir_terminal_destroy(h->native, s->id);
      if (result == HVIR_BUSY && s->lease) {
        hvir_terminal_release_frame(h->native, s->id, s->lease);
        hvir_terminal_destroy(h->native, s->id);
      }
    }
    h->states = s->next;
    free(s);
  }
  if (h->native)
    hvir_terminal_close(h->native);
  free(h);
}
static napi_value geometry_value(napi_env env, const hvir_terminal_geometry *g) {
  napi_value result = object(env);
  if (!put(env, result, "serial", big(env, g->serial)) ||
      !put(env, result, "backingScale", real(env, g->backing_scale)))
    return NULL;
#define METRIC(name, member)                                                                       \
  if (!put(env, result, name, number(env, g->member)))                                             \
  return NULL
  METRIC("columns", columns);
  METRIC("rows", rows);
  METRIC("width", width);
  METRIC("height", height);
  METRIC("cellWidth", cell_width);
  METRIC("cellHeight", cell_height);
  METRIC("contentWidth", content_width);
  METRIC("contentHeight", content_height);
  METRIC("paddingLeft", padding_left);
  METRIC("paddingTop", padding_top);
#undef METRIC
  return result;
}
static napi_value status_value(napi_env env, const hvir_terminal_status *s) {
  napi_value result = object(env);
  if (!put(env, result, "appliedSequence", big(env, s->applied_sequence)) ||
      !put(env, result, "frameCopies", big(env, s->frame_copies)) ||
      !put(env, result, "geometryFailureSerial", big(env, s->geometry_failure_serial)) ||
      !put(env, result, "ioAppliedMutation", big(env, s->io_applied_mutation)) ||
      !put(env, result, "appliedAppearanceSerial", big(env, s->applied_appearance_serial)) ||
      !put(env, result, "appearanceFailureSerial", big(env, s->appearance_failure_serial)) ||
      !put(env, result, "ioAppliedSequence", big(env, s->io_applied_sequence)) ||
      !put(env, result, "inputFailure", number(env, s->input_failure)) ||
      !put(env, result, "replySequence", big(env, s->reply_sequence)) ||
      !put(env, result, "queuedReplyBytes", number(env, (uint32_t)s->queued_reply_bytes)) ||
      !put(env, result, "failure", number(env, s->failure)) ||
      !put(env, result, "closing", boolean(env, s->closing != 0)) ||
      !put(env, result, "rendererHealth", number(env, s->renderer_health)) ||
      !put(env, result, "presentationFailure", number(env, s->presentation_failure)) ||
      !put(env, result, "geometry", geometry_value(env, &s->geometry)))
    return NULL;
  return result;
}
static napi_value frame_value(napi_env env, const hvir_terminal_frame *f) {
  if (f->plane_count > 4) {
    napi_throw_error(env, NULL, "Invalid native terminal frame metadata");
    return NULL;
  }
  napi_value result = object(env), planes;
  if (!checked(env, napi_create_array_with_length(env, f->plane_count, &planes)))
    return NULL;
#define FRAME_BIG(name, member)                                                                    \
  if (!put(env, result, name, big(env, f->member)))                                                \
  return NULL
#define FRAME_NUMBER(name, member)                                                                 \
  if (!put(env, result, name, number(env, f->member)))                                             \
  return NULL
  FRAME_BIG("lease", lease);
  FRAME_BIG("streamSequence", stream_sequence);
  FRAME_BIG("geometrySerial", geometry_serial);
  FRAME_BIG("snapshotMutation", snapshot_mutation);
  FRAME_BIG("modifier", modifier);
  FRAME_NUMBER("kind", kind);
  FRAME_NUMBER("screen", screen);
  FRAME_NUMBER("width", width);
  FRAME_NUMBER("height", height);
  FRAME_NUMBER("fourcc", fourcc);
  FRAME_NUMBER("planeCount", plane_count);
  FRAME_NUMBER("colorSpace", color_space);
  FRAME_NUMBER("origin", origin);
#undef FRAME_BIG
#undef FRAME_NUMBER
  if (!put(env, result, "premultiplied", boolean(env, f->premultiplied != 0)))
    return NULL;
  for (uint32_t i = 0; i < f->plane_count; i++) {
    napi_value p = object(env);
    if (!put(env, p, "fd", integer(env, f->fds[i])) ||
        !put(env, p, "stride", number(env, f->strides[i])) ||
        !put(env, p, "offset", number(env, f->offsets[i])) ||
        !put(env, p, "size", big(env, f->sizes[i])) ||
        !checked(env, napi_set_element(env, planes, i, p)))
      return NULL;
  }
  if (!put(env, result, "planes", planes))
    return NULL;
  if (f->kind == 1 && !put(env, result, "surface", bytes(env, &f->surface, sizeof(f->surface))))
    return NULL;
  return result;
}
static napi_value open_host(napi_env env, napi_value path, napi_value options) {
  char *library = text(env, path, 4096);
  if (!library)
    return NULL;
  binding_host *h = calloc(1, sizeof(*h));
  if (!h) {
    free(library);
    return outcome(env, HVIR_NOMEM);
  }
  char *node = NULL;
  uint32_t mode = 0;
  if (options) {
    napi_valuetype type;
    if (napi_typeof(env, options, &type) != napi_ok) goto invalid_options;
    if (type == napi_undefined) options = NULL;
    else if (type != napi_object) goto invalid_options;
  }
  if (options) {
    napi_value names; uint32_t count = 0;
    if (napi_get_property_names(env, options, &names) != napi_ok ||
        napi_get_array_length(env, names, &count) != napi_ok || count > 2) goto invalid_options;
    for (uint32_t i = 0; i < count; i++) {
      napi_value name, value;
      if (napi_get_element(env, names, i, &name) != napi_ok) goto invalid_options;
      char *key = text(env, name, 32);
      if (!key) goto invalid_options;
      if (napi_get_property(env, options, name, &value) != napi_ok) { free(key); goto invalid_options; }
      if (!strcmp(key, "renderNode")) {
        node = text(env, value, 255);
        free(key);
        if (!node) goto invalid_options;
      } else if (!strcmp(key, "presentationMode")) {
        char *requested = text(env, value, 8);
        free(key);
        if (!requested) goto invalid_options;
        if (!strcmp(requested, "pixels")) mode = 1;
        else if (strcmp(requested, "auto")) { free(requested); goto invalid_options; }
        free(requested);
      } else { free(key); goto invalid_options; }
    }
  }
#ifdef __linux__
  hvir_terminal_result code = hvir_terminal_open_linux(library, node, mode, &h->native);
#else
  hvir_terminal_result code = node || mode ? HVIR_PRESENTATION : hvir_terminal_open(library, NULL, &h->native);
#endif
  free(node);
  free(library);
  if (code != HVIR_OK) {
    free(h);
    return outcome(env, code);
  }
  napi_value result = outcome(env, code), wrapper = object(env);
  if (!result || !wrapper || !checked(env, napi_type_tag_object(env, wrapper, &host_tag)) ||
      !checked(env, napi_wrap(env, wrapper, h, finalize_host, NULL, NULL))) {
    finalize_host(env, h, NULL);
    return NULL;
  }
  /* After wrapping, the JS object's finalizer owns cleanup even if property setup fails. */
  return put(env, result, "host", wrapper) ? result : NULL;
invalid_options:
  free(node); free(library); free(h); bad_argument(env); return NULL;
}
static napi_value read_bytes(napi_env env, binding_host *h, uint64_t id, uint32_t capacity,
                             operation op, uint32_t key, uint32_t mods, uint32_t action,
                             const char *input) {
  const uint32_t bound = op == READ ? HVIR_TERMINAL_TEXT_MAX : HVIR_TERMINAL_REPLY_MAX;
  if (capacity > bound)
    return outcome(env, HVIR_BOUND);
  uint8_t *data = malloc(capacity ? capacity : 1);
  if (!data)
    return outcome(env, HVIR_NOMEM);
  size_t written = 0;
  hvir_terminal_result code =
      op == READ ? hvir_terminal_read(h->native, id, data, capacity, &written)
      : op == DRAIN
          ? hvir_terminal_drain(h->native, id, data, capacity, &written)
          : hvir_terminal_key(h->native, id, key, mods, action, input, data, capacity, &written);
  napi_value result = outcome(env, code);
  if (code == HVIR_OK && result && !put(env, result, "data", bytes(env, data, written)))
    result = NULL;
  free(data);
  return result;
}
static napi_value input_property(napi_env env, napi_value object, const char *name) {
  napi_value value;
  return checked(env, napi_get_named_property(env, object, name, &value)) ? value : NULL;
}
static bool input_number(napi_env env, napi_value object, const char *name, uint32_t *out) {
  napi_value value = input_property(env, object, name);
  return value && u32(env, value, out);
}
static bool input_bool(napi_env env, napi_value object, const char *name, bool *out) {
  napi_value value = input_property(env, object, name);
  if (!value || napi_get_value_bool(env, value, out) != napi_ok) { bad_argument(env); return false; }
  return true;
}
static bool input_coordinate(napi_env env, napi_value object, const char *name, double *out) {
  napi_value value = input_property(env, object, name);
  napi_valuetype type;
  if (!value || napi_typeof(env, value, &type) != napi_ok || type != napi_number ||
      napi_get_value_double(env, value, out) != napi_ok) { bad_argument(env); return false; }
  return true; /* C facade validates finite/range before native work. */
}
static bool input_keys(napi_env env, napi_value object, const char *allowed) {
  napi_value keys;
  uint32_t length;
  if (!checked(env, napi_get_property_names(env, object, &keys)) ||
      !checked(env, napi_get_array_length(env, keys, &length))) return false;
  for (uint32_t i = 0; i < length; i++) {
    napi_value key;
    if (!checked(env, napi_get_element(env, keys, i, &key))) return false;
    char *name = text(env, key, 64);
    if (!name) return false;
    char token[68];
    size_t n = strlen(name);
    token[0] = '|'; memcpy(token + 1, name, n); token[n + 1] = '|'; token[n + 2] = 0;
    free(name);
    if (!strstr(allowed, token)) { bad_argument(env); return false; }
  }
  return true;
}
static bool input_text(napi_env env, napi_value object, hvir_terminal_input_event *event) {
  napi_value value = input_property(env, object, "text");
  napi_valuetype type;
  if (!value || napi_typeof(env, value, &type) != napi_ok) return false;
  if (event->kind == HVIR_INPUT_PREEDIT && type == napi_null) return true;
  size_t length, written;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok || length == SIZE_MAX ||
      (event->kind != HVIR_INPUT_PASTE && length > 4096)) { bad_argument(env); return false; }
  uint8_t *data = malloc(length + 1);
  if (!data) { napi_throw_error(env, "HVIR_INPUT_ALLOCATION_UNSENT", "Native terminal input allocation failed"); return false; }
  if (!checked(env, napi_get_value_string_utf8(env, value, (char *)data, length + 1, &written)) ||
      written != length || (event->kind != HVIR_INPUT_PASTE && memchr(data, 0, length))) {
    free(data); bad_argument(env); return false;
  }
  event->text = data; event->text_length = length;
  return true;
}
bool hvir_query_binding_context(napi_env env, napi_value value, hvir_terminal_selection_context *out) {
  napi_value geometry;
  if (!input_keys(env, value, "|screen|geometrySerial|") ||
      !input_number(env, value, "screen", &out->screen) || out->screen > 1 ||
      !(geometry = input_property(env, value, "geometrySerial")) ||
      !u64(env, geometry, &out->geometry_serial) || !out->geometry_serial) {
    bad_argument(env); return false;
  }
  return true;
}
napi_value hvir_query_binding_selection(napi_env env, hvir_terminal_result code,
                                  const hvir_terminal_selection_result *out) {
  napi_value value = outcome(env, code);
  if (out->has_clicked_offset && !put(env, value, "clickedByteOffset", big(env, out->clicked_offset))) return NULL;
  return put(env, value, "stale", boolean(env, out->stale)) &&
    put(env, value, "hasSelection", boolean(env, out->has_selection)) &&
    put(env, value, "selectionSerial", big(env, out->selection_serial)) &&
    put(env, value, "screen", number(env, out->screen)) &&
    put(env, value, "geometrySerial", big(env, out->geometry_serial)) &&
    put(env, value, "requestedMutation", big(env, out->requested_mutation)) &&
    put(env, value, "effectSerialCutoff", big(env, out->effect_serial_cutoff)) ? value : NULL;
}
static bool current_link_query(napi_env env, napi_value query, double *x, double *y,
                                hvir_terminal_selection_context *context) {
  napi_value geometry;
  if (!input_keys(env, query, "|x|y|screen|geometrySerial|") ||
      !input_coordinate(env, query, "x", x) || !input_coordinate(env, query, "y", y) ||
      !input_number(env, query, "screen", &context->screen) || context->screen > 1 ||
      !(geometry = input_property(env, query, "geometrySerial")) ||
      !u64(env, geometry, &context->geometry_serial) || !context->geometry_serial) {
    bad_argument(env); return false;
  }
  return true;
}
static bool put_link(napi_env env, napi_value result, const hvir_terminal_link_query *value,
                      const uint8_t *uri, size_t length) {
  napi_value link = object(env);
  return put(env, link, "uri", bytes(env, uri, length)) &&
    put(env, link, "row", number(env, value->row)) && put(env, link, "column", number(env, value->column)) &&
    put(env, link, "screen", number(env, value->screen)) &&
    put(env, link, "streamSequence", big(env, value->sequence)) &&
    put(env, link, "snapshotMutation", big(env, value->mutation)) &&
    put(env, link, "geometrySerial", big(env, value->geometry)) && put(env, result, "link", link);
}
static napi_value input_operation(napi_env env, binding_host *host, uint64_t id, napi_value value, bool read_only, uint32_t fallback, const hvir_terminal_selection_context *context) {
  hvir_terminal_input_event event = {.encoding_fallback = fallback};
  if (context) { event.selection_enabled = true; event.selection_screen = context->screen; event.selection_geometry = context->geometry_serial; }
  char *kind = text(env, input_property(env, value, "kind"), 16);
  if (!kind) return NULL;
  const char *allowed = NULL;
  if (!strcmp(kind, "key")) {
    event.kind = HVIR_INPUT_KEY;
    allowed = "|kind|key|modifiers|consumedModifiers|action|text|unshiftedCodepoint|composing|optionAsAlt|";
  } else if (!strcmp(kind, "paste")) { event.kind = HVIR_INPUT_PASTE; allowed = "|kind|text|"; }
  else if (!strcmp(kind, "preedit")) { event.kind = HVIR_INPUT_PREEDIT; allowed = "|kind|text|"; }
  else if (!strcmp(kind, "focus")) { event.kind = HVIR_INPUT_FOCUS; allowed = "|kind|focused|"; }
  else if (!strcmp(kind, "pointer")) { event.kind = HVIR_INPUT_POINTER; allowed = "|kind|x|y|modifiers|button|action|"; }
  else if (!strcmp(kind, "wheel")) { event.kind = HVIR_INPUT_WHEEL; allowed = "|kind|x|y|deltaX|deltaY|precision|modifiers|"; }
  else if (!strcmp(kind, "caret")) { event.kind = HVIR_INPUT_CARET; allowed = "|kind|"; }
  free(kind);
  if (!allowed || !input_keys(env, value, allowed)) goto invalid;
  if (event.kind == HVIR_INPUT_KEY || event.kind == HVIR_INPUT_PASTE || event.kind == HVIR_INPUT_PREEDIT)
    if (!input_text(env, value, &event)) goto failed;
  if (event.kind == HVIR_INPUT_KEY) {
    if (!input_number(env, value, "key", &event.key) ||
        !input_number(env, value, "modifiers", &event.modifiers) ||
        !input_number(env, value, "consumedModifiers", &event.consumed_modifiers) ||
        !input_number(env, value, "action", &event.action) ||
        !input_number(env, value, "unshiftedCodepoint", &event.unshifted_codepoint) ||
        !input_bool(env, value, "composing", &event.composing)) goto failed;
    napi_value option = input_property(env, value, "optionAsAlt");
    napi_valuetype type;
    if (!option || napi_typeof(env, option, &type) != napi_ok) goto invalid;
    if (type == napi_boolean) {
      bool alt; if (napi_get_value_bool(env, option, &alt) != napi_ok) goto invalid;
      event.option_as_alt = alt ? 1 : 0;
    } else {
      char *side = text(env, option, 5);
      if (!side) goto failed;
      event.option_as_alt = !strcmp(side, "left") ? 2 : !strcmp(side, "right") ? 3 : 4;
      free(side); if (event.option_as_alt == 4) goto invalid;
    }
  } else if (event.kind == HVIR_INPUT_FOCUS) {
    if (!input_bool(env, value, "focused", &event.focused)) goto failed;
  } else if (event.kind == HVIR_INPUT_POINTER || event.kind == HVIR_INPUT_WHEEL) {
    if (!input_coordinate(env, value, "x", &event.x) || !input_coordinate(env, value, "y", &event.y) ||
        !input_number(env, value, "modifiers", &event.modifiers)) goto failed;
    if (event.kind == HVIR_INPUT_WHEEL) {
      if (!input_coordinate(env, value, "deltaX", &event.delta_x) ||
          !input_coordinate(env, value, "deltaY", &event.delta_y) ||
          !input_bool(env, value, "precision", &event.precision)) goto failed;
    } else {
      bool has_action;
      if (napi_has_named_property(env, value, "button", &event.has_button) != napi_ok ||
          napi_has_named_property(env, value, "action", &has_action) != napi_ok ||
          has_action != event.has_button) goto invalid;
      if (event.has_button && (!input_number(env, value, "button", &event.button) ||
          !input_number(env, value, "action", &event.action))) goto failed;
    }
  }
  hvir_terminal_input_result output = {0};
  hvir_terminal_result code = hvir_terminal_input(host->native, id, &event, read_only, &output);
  free((void *)event.text); event.text = NULL;
  if (code == HVIR_NOMEM && !output.requested_mutation) output.capacity = 0;
  napi_value result = outcome(env, code), source;
  const char *origin = output.source == 1 ? "user" : "terminal-response";
  if (!result || !put(env, result, "requestedMutation", big(env, output.requested_mutation)) ||
      !put(env, result, "capacity", real(env, (double)output.capacity))) goto output_failed;
  if (code != HVIR_OK) { hvir_terminal_input_result_free(&output); return result; }
  if (!checked(env, napi_create_string_utf8(env, origin, NAPI_AUTO_LENGTH, &source)) ||
      !put(env, result, "source", source) || !put(env, result, "data", bytes(env, output.data, output.length))) goto output_failed;
  if ((event.kind == HVIR_INPUT_POINTER || event.kind == HVIR_INPUT_WHEEL) &&
      !put(env, result, "captured", boolean(env, output.captured))) goto output_failed;
  if (event.selection_enabled && (!put(env, result, "hasSelection", boolean(env, output.has_selection)) ||
      !put(env, result, "selectionSerial", big(env, output.selection_serial)) ||
      !put(env, result, "selectionResult", number(env, output.selection_result)) ||
      !put(env, result, "linkCandidate", boolean(env, output.link_candidate)))) goto output_failed;
  if (output.has_caret) {
    napi_value caret = object(env);
    if (!put(env, caret, "x", real(env, output.caret_x)) || !put(env, caret, "y", real(env, output.caret_y)) ||
        !put(env, caret, "width", real(env, output.caret_width)) || !put(env, caret, "height", real(env, output.caret_height)) ||
        !put(env, caret, "geometrySerial", big(env, output.geometry_serial)) || !put(env, result, "caret", caret)) goto output_failed;
  }
  hvir_terminal_input_result_free(&output);
  return result;
output_failed:
  hvir_terminal_input_result_free(&output); return NULL;
invalid:
  bad_argument(env);
failed:
  free((void *)event.text); return NULL;
}

static napi_value appearance_operation(napi_env env, binding_host *host, uint64_t id, uint64_t serial, napi_value value) {
  hvir_terminal_appearance appearance = {0};
  char *family = text(env, input_property(env, value, "fontFamily"), 1024);
  char *shape = text(env, input_property(env, value, "cursorShape"), 16);
  char *blink = text(env, input_property(env, value, "cursorBlink"), 16);
  char *mode = text(env, input_property(env, value, "appearance"), 5);
  bool valid = family && shape && blink && mode &&
    input_keys(env, value, "|fontFamily|fontSize|ligatures|cursorShape|cursorBlink|appearance|colors|") &&
    input_coordinate(env, value, "fontSize", &appearance.font_size) &&
    input_bool(env, value, "ligatures", &appearance.ligatures);
  if (valid) {
    appearance.cursor_shape = !strcmp(shape, "block") ? 0 : !strcmp(shape, "bar") ? 1 :
      !strcmp(shape, "underline") ? 2 : !strcmp(shape, "hollow-block") ? 3 : 4;
    appearance.cursor_blink = !strcmp(blink, "terminal") ? 0 : !strcmp(blink, "blinking") ? 1 :
      !strcmp(blink, "steady") ? 2 : 3;
    appearance.light = !strcmp(mode, "light");
    valid = appearance.cursor_shape < 4 && appearance.cursor_blink < 3 &&
      (appearance.light || !strcmp(mode, "dark"));
    napi_value colors = input_property(env, value, "colors");
    bool array = false; uint32_t length = 0;
    valid = valid && colors && napi_is_array(env, colors, &array) == napi_ok && array &&
      napi_get_array_length(env, colors, &length) == napi_ok && length == 22;
    for (uint32_t i = 0; valid && i < 22; i++) {
      napi_value color;
      valid = napi_get_element(env, colors, i, &color) == napi_ok && u32(env, color, &appearance.colors[i]) &&
        appearance.colors[i] <= 0xffffff;
    }
  }
  appearance.font_family = family;
  uint64_t mutation = 0;
  hvir_terminal_result code = valid ? hvir_terminal_appearance_set(host->native, id, serial, &appearance, &mutation) : HVIR_INVALID;
  free(family); free(shape); free(blink); free(mode);
  if (!valid) { bad_argument(env); return NULL; }
  napi_value result = outcome(env, code);
  return result && put(env, result, "requestedMutation", big(env, mutation)) ? result : NULL;
}

static napi_value invoke(napi_env env, napi_callback_info info) {
  static const size_t counts[] = {1, 3, 4, 5, 2, 3, 3, 7, 2, 2, 3, 2, 1, 3, 4, 3, 2, 3, 3, 4, 4, 3, 3, 3, 3, 3, 4, 3, 4};
  size_t argc = 8;
  napi_value args[8];
  void *data;
  if (!checked(env, napi_get_cb_info(env, info, &argc, args, NULL, &data)))
    return NULL;
  operation op = (operation)(uintptr_t)data;
  if (op == OPEN ? (argc != 1 && argc != 2) : op == RESIZE ? (argc != 5 && argc != 6) : op == INPUT ? (argc < 3 || argc > 6) : argc != counts[op]) {
    bad_argument(env);
    return NULL;
  }
  if (op == OPEN)
    return open_host(env, args[0], argc == 2 ? args[1] : NULL);
  binding_host *h = host(env, args[0]);
  if (!h)
    return NULL;
  if (!h->native)
    return outcome(env, HVIR_CLOSED);
  uint64_t id = 0, serial = 0;
  uint32_t width = 0, height = 0, capacity = 0;
  if (op != CREATE && op != CLOSE && !u64(env, args[1], &id))
    return NULL;
  if (op == RETIRE_FRAME_BEGIN || op == RETIRE_FRAME_STATUS) {
    if (!u64(env, args[2], &serial)) return NULL;
    uint64_t request = 0;
    uint32_t status = 0;
    if (op == RETIRE_FRAME_STATUS && !u64(env, args[3], &request)) return NULL;
    const hvir_terminal_result code = op == RETIRE_FRAME_BEGIN
      ? hvir_terminal_retire_frame_begin(h->native, id, serial, &request)
      : hvir_terminal_retire_frame_status(h->native, id, serial, request, &status);
    napi_value value = outcome(env, code);
    if (!value) return NULL;
    if (code == HVIR_OK && !put(env, value,
        op == RETIRE_FRAME_BEGIN ? "request" : "status",
        op == RETIRE_FRAME_BEGIN ? big(env, request) : number(env, status))) return NULL;
    return value;
  }
  if (op == INPUT) {
    bool read_only = false;
    if (argc >= 4) {
      napi_valuetype type;
      if (napi_typeof(env, args[3], &type) != napi_ok) return NULL;
      if (type != napi_undefined && napi_get_value_bool(env, args[3], &read_only) != napi_ok) { bad_argument(env); return NULL; }
    }
    uint32_t fallback = 0;
    if (argc >= 5) {
      napi_valuetype type;
      if (napi_typeof(env, args[4], &type) != napi_ok) return NULL;
      if (type != napi_undefined) {
        char *name = text(env, args[4], 17);
        if (!name) return NULL;
        fallback = !strcmp(name, "csi-u") ? 1 : !strcmp(name, "modify-other-keys") ? 2 : 3;
        free(name);
        if (fallback == 3) { bad_argument(env); return NULL; }
      }
    }
    hvir_terminal_selection_context context = {0}, *selection = NULL;
    if (argc == 6) {
      napi_valuetype type;
      if (napi_typeof(env, args[5], &type) != napi_ok) return NULL;
      if (type != napi_undefined) {
        if (!hvir_query_binding_context(env, args[5], &context)) return NULL;
        selection = &context;
      }
    }
    return input_operation(env, h, id, args[2], read_only, fallback, selection);
  }
  if (op == CREATE) {
    if (!u32(env, args[1], &width) || !u32(env, args[2], &height))
      return NULL;
    binding_state *s = calloc(1, sizeof(*s));
    if (!s)
      return outcome(env, HVIR_NOMEM);
    hvir_terminal_result code = hvir_terminal_create_begin(h->native, width, height, &s->id);
    if (code != HVIR_OK) {
      free(s);
      return outcome(env, code);
    }
    s->next = h->states;
    h->states = s;
    napi_value result = outcome(env, code);
    return put(env, result, "id", big(env, s->id)) ? result : NULL;
  }
  if (op == CLOSE) {
    hvir_terminal_result code = hvir_terminal_close(h->native);
    if (code == HVIR_OK) {
      h->native = NULL;
      if (h->frame_ready_cleanup_registered) {
        (void)napi_remove_env_cleanup_hook(env, cleanup_frame_ready, h);
        h->frame_ready_cleanup_registered = false;
      }
      stop_frame_ready(h);
    }
    return outcome(env, code);
  }
  if (op == FEED) {
    napi_typedarray_type type;
    size_t length, offset;
    void *input;
    napi_value buffer;
    bool plain = false;
    if (!u64(env, args[2], &serial))
      return NULL;
    if (napi_get_typedarray_info(env, args[3], &type, &length, &input, &buffer, &offset) !=
            napi_ok ||
        type != napi_uint8_array || napi_is_arraybuffer(env, buffer, &plain) != napi_ok || !plain) {
      bad_argument(env);
      return NULL;
    }
    if (length > HVIR_TERMINAL_FEED_MAX)
      return outcome(env, HVIR_BOUND);
    uint8_t *copy = malloc(length ? length : 1);
    if (!copy)
      return outcome(env, HVIR_NOMEM);
    if (length)
      memcpy(copy, input, length);
    size_t consumed = 0;
    hvir_terminal_result code = hvir_terminal_feed_prefix(h->native, id, serial, copy, length,
                                                         &consumed);
    free(copy);
    napi_value result = outcome(env, code);
    if (code != HVIR_OK) return result;
    return put(env, result, "consumed", number(env, (uint32_t)consumed)) ? result : NULL;
  }
  if (op == APPEARANCE) {
    if (!u64(env, args[2], &serial)) return NULL;
    return appearance_operation(env, h, id, serial, args[3]);
  }
  if (op == RESIZE) {
    if (!u64(env, args[2], &serial) || !u32(env, args[3], &width) || !u32(env, args[4], &height))
      return NULL;
    double scale = 1;
    if (argc == 6 && napi_get_value_double(env, args[5], &scale) != napi_ok) {
      bad_argument(env);
      return NULL;
    }
    return outcome(env, hvir_terminal_resize_scaled(h->native, id, serial, width, height, scale));
  }
  if (op == PRESENTATION_MODE) {
    if (!u32(env, args[2], &width)) return NULL;
    return outcome(env, hvir_terminal_presentation_mode(h->native, id, width));
  }
  if (op == RENDERER_INFO) {
    hvir_terminal_renderer_info info;
    hvir_terminal_result code = hvir_terminal_renderer_info_get(h->native, id, &info);
    napi_value result = outcome(env, code);
    if (code != HVIR_OK) return result;
    napi_value value = object(env), string;
    if (!put(env, value, "available", boolean(env, info.available)) ||
        !put(env, value, "pixelFrames", big(env, info.pixel_frames)) ||
        !put(env, value, "dmaBufFrames", big(env, info.dma_buf_frames))) return NULL;
#define INFO_STRING(name, member) do { if (!checked(env, napi_create_string_utf8(env, info.member, NAPI_AUTO_LENGTH, &string)) || !put(env, value, name, string)) return NULL; } while (0)
    INFO_STRING("glVendor", gl_vendor); INFO_STRING("glRenderer", gl_renderer);
    INFO_STRING("glVersion", gl_version); INFO_STRING("eglVendor", egl_vendor);
    INFO_STRING("eglVersion", egl_version); INFO_STRING("renderNode", render_node);
#undef INFO_STRING
    return put(env, result, "info", value) ? result : NULL;
  }
  if (op == VISIBILITY) {
    bool visible;
    if (napi_get_value_bool(env, args[2], &visible) != napi_ok) {
      bad_argument(env);
      return NULL;
    }
    return outcome(env, hvir_terminal_visibility(h->native, id, visible ? 1 : 0));
  }
  if (op == COPY_FRAME) {
    if (!u64(env, args[2], &serial) || !u32(env, args[3], &capacity)) return NULL;
    if (!capacity || capacity > HVIR_TERMINAL_PIXEL_MAX) return outcome(env, HVIR_BOUND);
    binding_state *s = *state_link(h, id);
    if (!s || !serial || serial != s->lease) return outcome(env, HVIR_INVALID);
    size_t required = 0;
    if (!hvir_terminal_packed_pixel_bytes(s->frame_width, s->frame_height, &required) ||
        capacity < required) return outcome(env, HVIR_BOUND);
    /* Own exactly this held image. No borrowed producer storage or pooled Buffer
     * crosses the caller-worker transfer boundary. */
    void *data = NULL;
    napi_value storage;
    if (!checked(env, napi_create_arraybuffer(env, required, &data, &storage))) return NULL;
    size_t written = 0;
    uint32_t stride = 0;
    hvir_terminal_result code = hvir_terminal_copy_frame(h->native, id, serial, data,
                                                        required, &written, &stride);
    napi_value result = outcome(env, code);
    if (code == HVIR_OK) {
      if (written != required || stride != s->frame_width * 4u) {
        napi_throw_error(env, NULL, "Invalid native terminal copied layout");
        return NULL;
      }
      napi_value pixels;
      if (!checked(env, napi_create_typedarray(env, napi_uint8_array, written, storage, 0, &pixels)) ||
          !put(env, result, "data", pixels) || !put(env, result, "stride", number(env, stride)))
        return NULL;
    }
    return result;
  }
  if (op == INSPECT) {
    hvir_terminal_status status;
    hvir_terminal_result code = hvir_terminal_inspect(h->native, id, &status);
    napi_value result = outcome(env, code);
    return code != HVIR_OK || put(env, result, "status", status_value(env, &status)) ? result
                                                                                     : NULL;
  }
  if (op == READ || op == DRAIN) {
    if (!u32(env, args[2], &capacity))
      return NULL;
    return read_bytes(env, h, id, capacity, op, 0, 0, 0, NULL);
  }
  if (op == KEY) {
    uint32_t key, mods, action;
    if (!u32(env, args[2], &key) || !u32(env, args[3], &mods) || !u32(env, args[4], &action) ||
        !u32(env, args[6], &capacity))
      return NULL;
    char *input = text(env, args[5], HVIR_TERMINAL_FEED_MAX);
    if (!input)
      return NULL;
    napi_value result = read_bytes(env, h, id, capacity, KEY, key, mods, action, input);
    free(input);
    return result;
  }
  if (op == EVENT) {
    hvir_terminal_event event;
    hvir_terminal_effect_status status = {0};
    hvir_terminal_result code = hvir_terminal_next_event(h->native, id, &event);
    hvir_terminal_result info = hvir_terminal_effects_status(h->native, id, &status);
    napi_value result = outcome(env, code);
    if (info == HVIR_OK && (!put(env, result, "droppedEffects", big(env, status.dropped_effects)) ||
      !put(env, result, "semanticGeneration", big(env, status.semantic_generation)))) return NULL;
    if (code != HVIR_OK) return result;
    napi_value value = object(env);
    return put(env, value, "kind", number(env, event.kind)) &&
      put(env, value, "action", number(env, event.action)) &&
      put(env, value, "screen", number(env, event.screen)) &&
      put(env, value, "row", number(env, event.row)) &&
      put(env, value, "column", number(env, event.column)) &&
      put(env, value, "sequence", big(env, event.sequence)) &&
      put(env, value, "eventSerial", big(env, event.event_serial)) &&
      (!event.boundary || put(env, value, "boundary", big(env, event.boundary))) &&
      put(env, value, "truncated", boolean(env, event.truncated != 0)) &&
      put(env, value, "data", bytes(env, event.data, event.length)) &&
      put(env, value, "extra", bytes(env, event.extra, event.extra_length)) &&
      put(env, result, "event", value) ? result : NULL;
  }
  if (op == SELECTION || op == EXTRACT_BEGIN) {
    hvir_terminal_selection_context context;
    if (!hvir_query_binding_context(env, args[3], &context)) return NULL;
    hvir_terminal_selection_result observed = {0};
    hvir_terminal_result code;
    if (op == SELECTION) {
      char *action = text(env, args[2], 15);
      if (!action) return NULL;
      uint32_t selected = !strcmp(action, "state") ? HVIR_SELECTION_STATE :
        !strcmp(action, "select-all") ? HVIR_SELECTION_ALL :
        !strcmp(action, "selection-clear") ? HVIR_SELECTION_CLEAR :
        !strcmp(action, "clear") ? HVIR_SELECTION_TERMINAL_CLEAR :
        !strcmp(action, "reset") ? HVIR_SELECTION_RESET : UINT32_MAX;
      free(action);
      if (selected == UINT32_MAX) { bad_argument(env); return NULL; }
      code = hvir_terminal_selection(h->native, id, selected, &context, &observed);
    } else {
      if (!u64(env, args[2], &serial)) return NULL;
      code = hvir_terminal_extract_begin(h->native, id, serial, &context, &observed);
    }
    napi_value value = hvir_query_binding_selection(env, code, &observed);
    if (op == EXTRACT_BEGIN && !put(env, value, "cursor", big(env, observed.cursor))) value = NULL;
    if (!value && observed.cursor) hvir_terminal_extract_close(h->native, id, observed.cursor);
    return value;
  }
  if (op == EXTRACT_NEXT || op == EXTRACT_FINISH || op == EXTRACT_CLOSE) {
    if (!u64(env, args[2], &serial)) return NULL;
    if (op == EXTRACT_CLOSE) return outcome(env, hvir_terminal_extract_close(h->native, id, serial));
    hvir_terminal_selection_result observed = {0};
    if (op == EXTRACT_FINISH) {
      hvir_terminal_result code = hvir_terminal_extract_finish(h->native, id, serial, &observed);
      napi_value value = hvir_query_binding_selection(env, code, &observed);
      if (!value || !hvir_query_binding_resolution(env, value, &observed)) {
        hvir_terminal_extract_close(h->native, id, serial);
        return NULL;
      }
      return value;
    }
    uint8_t chunk[HVIR_TERMINAL_SELECTION_CHUNK];
    hvir_terminal_result code = hvir_terminal_extract_next(h->native, id, serial, chunk, sizeof(chunk), &observed);
    if (observed.length > sizeof(chunk) || observed.visited > HVIR_TERMINAL_SELECTION_VISITS ||
        observed.work > HVIR_TERMINAL_SELECTION_VISITS) {
      hvir_terminal_extract_close(h->native, id, serial);
      napi_throw_error(env, NULL, "Invalid native selection chunk metadata"); return NULL;
    }
    napi_value value = outcome(env, code);
    if (!put(env, value, "stale", boolean(env, observed.stale)) ||
      !put(env, value, "cursor", big(env, observed.cursor)) ||
      !put(env, value, "selectionSerial", big(env, observed.selection_serial)) ||
      !put(env, value, "data", bytes(env, chunk, observed.length)) ||
      !put(env, value, "done", boolean(env, observed.done)) ||
      !put(env, value, "visited", number(env, (uint32_t)observed.visited)) ||
      !put(env, value, "work", number(env, (uint32_t)observed.work))) {
      hvir_terminal_extract_close(h->native, id, serial); return NULL;
    }
    if (observed.has_clicked_offset && !put(env, value, "clickedByteOffset", big(env, observed.clicked_offset))) {
      hvir_terminal_extract_close(h->native, id, serial); return NULL;
    }
    return value;
  }
  if (op == LINK_ROW_BEGIN) {
    hvir_terminal_selection_context context;
    double x, y;
    if (!current_link_query(env, args[2], &x, &y, &context)) return NULL;
    uint8_t uri[65536]; size_t length = 0;
    hvir_terminal_selection_result observed = {0};
    hvir_terminal_link_query facts = {0};
    hvir_terminal_result code = hvir_terminal_link_row_begin(h->native, id, x, y, &context,
      &observed, &facts, uri, sizeof(uri), &length);
    if (length > sizeof(uri)) {
      if (observed.cursor) hvir_terminal_extract_close(h->native, id, observed.cursor);
      napi_throw_error(env, NULL, "Invalid native link metadata"); return NULL;
    }
    napi_value value = hvir_query_binding_selection(env, code, &observed);
    if (!put(env, value, "cursor", big(env, observed.cursor)) ||
        !put(env, value, "column", number(env, observed.column)) ||
        (code == HVIR_OK && length && !put_link(env, value, &facts, uri, length))) {
      if (observed.cursor) hvir_terminal_extract_close(h->native, id, observed.cursor);
      return NULL;
    }
    return value;
  }
  if (op == LINK || op == LINK_CURRENT) {
    napi_value query = args[2], field;
    hvir_terminal_link_query value = {0};
    uint8_t uri[65536]; size_t length = 0;
    hvir_terminal_result code;
    if (op == LINK_CURRENT) {
      hvir_terminal_selection_context context;
      double x, y;
      if (!current_link_query(env, query, &x, &y, &context)) return NULL;
      code = hvir_terminal_link_current(h->native, id, x, y, &context, &value, uri, sizeof(uri), &length);
    } else {
      if (!input_number(env, query, "row", &value.row) ||
        !input_number(env, query, "column", &value.column) ||
        !input_number(env, query, "screen", &value.screen)) return NULL;
      if (!checked(env, napi_get_named_property(env, query, "expectedSequence", &field)) ||
        !u64(env, field, &value.sequence) ||
        !checked(env, napi_get_named_property(env, query, "expectedMutation", &field)) ||
        !u64(env, field, &value.mutation) ||
        !checked(env, napi_get_named_property(env, query, "expectedGeometrySerial", &field)) ||
        !u64(env, field, &value.geometry)) return NULL;
      code = hvir_terminal_link(h->native, id, &value, uri, sizeof(uri), &length);
    }
    if (length > sizeof(uri)) { napi_throw_error(env, NULL, "Invalid native link metadata"); return NULL; }
    napi_value result = outcome(env, code);
    if (code != HVIR_OK || !length) return result;
    return put_link(env, result, &value, uri, length) ? result : NULL;
  }
  if (op == TAKE_FRAME) {
    hvir_terminal_frame frame;
    hvir_terminal_result code = hvir_terminal_take_frame(h->native, id, &frame);
    napi_value result = outcome(env, code);
    if (code != HVIR_OK)
      return result;
    binding_state *s = *state_link(h, id);
    if (!s) {
      hvir_terminal_release_frame(h->native, id, frame.lease);
      return outcome(env, HVIR_INVALID);
    }
    s->lease = frame.lease;
    s->frame_width = frame.width;
    s->frame_height = frame.height;
    napi_value value = result ? frame_value(env, &frame) : NULL;
    if (!value || !put(env, result, "frame", value)) {
      hvir_terminal_result released = hvir_terminal_release_frame(h->native, id, frame.lease);
      if (released == HVIR_OK || released == HVIR_PRESENTATION) {
        s->lease = 0;
        s->frame_width = s->frame_height = 0;
      }
      return NULL;
    }
    return result;
  }
  if (op == RELEASE_FRAME) {
    if (!u64(env, args[2], &serial))
      return NULL;
    hvir_terminal_result code = hvir_terminal_release_frame(h->native, id, serial);
    binding_state *s = *state_link(h, id);
    if (s && s->lease == serial && (code == HVIR_OK || code == HVIR_PRESENTATION)) {
      s->lease = 0;
      s->frame_width = s->frame_height = 0;
    }
    return outcome(env, code);
  }
  hvir_terminal_result code = hvir_terminal_destroy(h->native, id);
  if (code == HVIR_OK) {
    binding_state **link = state_link(h, id), *s = *link;
    if (s) {
      *link = s->next;
      free(s);
    }
  }
  return outcome(env, code);
}
static napi_value initialize(napi_env env, napi_value exports) {
  static const char *names[] = {"open",         "createBegin", "feed", "resize", "inspect",
                                "read",         "drain",       "key",  "event",  "takeFrame",
                                "releaseFrame", "destroy",     "close", "visibility", "copyFrame", "presentationMode", "rendererInfo", "input", "link", "selection", "extractBegin", "extractNext", "extractFinish", "extractClose", "linkCurrent", "linkRowBegin", "appearance", "retireFrameBegin", "retireFrameStatus"};
  for (size_t i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
    napi_value function;
    if (!checked(env, napi_create_function(env, names[i], NAPI_AUTO_LENGTH, invoke,
                                           (void *)(uintptr_t)i, &function)) ||
        !put(env, exports, names[i], function))
      return NULL;
  }
  napi_value subscribe;
  if (!checked(env, napi_create_function(env, "subscribeFrameReady", NAPI_AUTO_LENGTH,
                                        subscribe_frame_ready, NULL, &subscribe)) ||
      !put(env, exports, "subscribeFrameReady", subscribe))
    return NULL;
  return hvir_query_binding_register(env, exports) ? exports : NULL;
}
NAPI_MODULE(hvir_native_terminal_host, initialize)
