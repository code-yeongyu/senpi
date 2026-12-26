#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysctl.h>
#include <unistd.h>
#define PI_CLIPBOARD_WRITE
#include "../../clipboard.h"

static CGEventFlags modifier_mask_for_name(const char* name) {
    if (strcmp(name, "shift") == 0) return kCGEventFlagMaskShift;
    if (strcmp(name, "command") == 0) return kCGEventFlagMaskCommand;
    if (strcmp(name, "control") == 0) return kCGEventFlagMaskControl;
    if (strcmp(name, "option") == 0) return kCGEventFlagMaskAlternate;
    return 0;
}

static napi_value is_modifier_pressed(napi_env env, napi_callback_info info) {
    napi_get_cb_info_fn napi_get_cb_info = (napi_get_cb_info_fn)node_symbol("napi_get_cb_info");
    napi_get_value_string_utf8_fn napi_get_value_string_utf8 =
        (napi_get_value_string_utf8_fn)node_symbol("napi_get_value_string_utf8");
    napi_get_boolean_fn napi_get_boolean = (napi_get_boolean_fn)node_symbol("napi_get_boolean");

    bool pressed = false;
    if (napi_get_cb_info && napi_get_value_string_utf8) {
        size_t argc = 1;
        napi_value args[1] = {0};
        if (napi_get_cb_info(env, info, &argc, args, 0, 0) == 0 && argc >= 1 && args[0]) {
            char name[16] = {0};
            size_t copied = 0;
            if (napi_get_value_string_utf8(env, args[0], name, sizeof(name), &copied) == 0) {
                CGEventFlags mask = modifier_mask_for_name(name);
                if (mask != 0) {
                    CGEventFlags flags = CGEventSourceFlagsState(kCGEventSourceStateCombinedSessionState);
                    pressed = (flags & mask) != 0;
                }
            }
        }
    }

    napi_value result = 0;
    if (!napi_get_boolean || napi_get_boolean(env, pressed, &result) != 0) {
        return fail(env, "Could not inspect modifier state");
    }
    return result;
}

typedef struct {
    napi_async_work work;
    napi_deferred deferred;
    double rate;
} refresh_rate_job;

// Fills `ancestors` with the processes that started this one, nearest first, without launchd. Returns how many.
static int read_ancestors(pid_t* ancestors, int capacity) {
    int count = 0;
    pid_t pid = getpid();
    while (count < capacity) {
        struct kinfo_proc process;
        size_t size = sizeof(process);
        int query[] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
        if (sysctl(query, 4, &process, &size, 0, 0) != 0 || size == 0) break;
        pid = process.kp_eproc.e_ppid;
        if (pid <= 1) break;
        ancestors[count++] = pid;
    }
    return count;
}

// The terminal's window: the frontmost one of a process that started this one, else (tmux, a terminal whose shells
// belong to a daemon) the frontmost one, which is the terminal's whenever it has the focus.
static CGRect terminal_window_bounds(void) {
    CGRect bounds = CGRectNull;
    pid_t ancestors[64];
    int ancestor_count = read_ancestors(ancestors, 64);
    NSArray* windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    for (NSDictionary* window in windows) {
        if ([window[(__bridge NSString*)kCGWindowLayer] intValue] != 0) continue;
        CGRect rect;
        CFDictionaryRef box = (__bridge CFDictionaryRef)window[(__bridge NSString*)kCGWindowBounds];
        if (!box || !CGRectMakeWithDictionaryRepresentation(box, &rect)) continue;
        pid_t owner = [window[(__bridge NSString*)kCGWindowOwnerPID] intValue];
        for (int index = 0; index < ancestor_count; index++) {
            if (ancestors[index] == owner) return rect;
        }
        if (CGRectIsNull(bounds)) bounds = rect;
    }
    return bounds;
}

static CGDirectDisplayID terminal_display(void) {
    CGRect window = terminal_window_bounds();
    CGDirectDisplayID displays[16];
    uint32_t count = 0;
    CGDirectDisplayID widest = CGMainDisplayID();
    if (CGRectIsNull(window) || CGGetDisplaysWithRect(window, 16, displays, &count) != kCGErrorSuccess) return widest;
    double covered = 0;
    for (uint32_t index = 0; index < count; index++) {
        CGRect shared = CGRectIntersection(window, CGDisplayBounds(displays[index]));
        double area = CGRectIsNull(shared) ? 0 : shared.size.width * shared.size.height;
        if (area <= covered) continue;
        covered = area;
        widest = displays[index];
    }
    return widest;
}

// The first call connects to the window server, which takes tens of milliseconds, so it runs off the JavaScript thread.
static void read_refresh_rate(napi_env env, void* data) {
    (void)env;
    refresh_rate_job* job = data;
    @autoreleasepool {
        CGDisplayModeRef mode = CGDisplayCopyDisplayMode(terminal_display());
        if (!mode) return;
        job->rate = CGDisplayModeGetRefreshRate(mode);
        CGDisplayModeRelease(mode);
    }
}

static void complete_refresh_rate(napi_env env, int status, void* data) {
    refresh_rate_job* job = data;
    napi_create_double_fn create_double = (napi_create_double_fn)node_symbol("napi_create_double");
    napi_settle_deferred_fn resolve = (napi_settle_deferred_fn)node_symbol("napi_resolve_deferred");
    napi_async_work_fn delete_work = (napi_async_work_fn)node_symbol("napi_delete_async_work");
    // Work is only cancelled while the process shuts down, when no script waits for the promise any more.
    if (status == 0) {
        napi_value rate = 0;
        if (!create_double || create_double(env, job->rate, &rate) != 0) rate = undefined_value(env);
        if (resolve) resolve(env, job->deferred, rate);
    }
    if (delete_work) delete_work(env, job->work);
    free(job);
}

static napi_value get_display_refresh_rate(napi_env env, napi_callback_info info) {
    (void)info;
    napi_create_async_work_fn create_work = (napi_create_async_work_fn)node_symbol("napi_create_async_work");
    napi_async_work_fn queue_work = (napi_async_work_fn)node_symbol("napi_queue_async_work");
    napi_async_work_fn delete_work = (napi_async_work_fn)node_symbol("napi_delete_async_work");
    napi_create_promise_fn create_promise = (napi_create_promise_fn)node_symbol("napi_create_promise");
    napi_create_string_utf8_fn create_string = (napi_create_string_utf8_fn)node_symbol("napi_create_string_utf8");
    if (!create_work || !queue_work || !delete_work || !create_promise || !create_string) return undefined_value(env);
    refresh_rate_job* job = calloc(1, sizeof(*job));
    if (!job) return undefined_value(env);
    napi_value name = 0;
    napi_value promise = 0;
    if (create_string(env, "refreshRate", NAPI_AUTO_LENGTH, &name) != 0 ||
        create_work(env, 0, name, read_refresh_rate, complete_refresh_rate, job, &job->work) != 0) {
        free(job);
        return undefined_value(env);
    }
    if (create_promise(env, &job->deferred, &promise) != 0 || queue_work(env, job->work) != 0) {
        delete_work(env, job->work);
        free(job);
        return undefined_value(env);
    }
    return promise;
}

static void clipboard_execute(clipboard_job* job) {
    @autoreleasepool {
        NSPasteboard* pasteboard = [NSPasteboard generalPasteboard];
        if (!pasteboard) {
            job->error = "Could not open clipboard";
        } else if (job->operation == CLIPBOARD_WRITE) {
            NSString* text = [[NSString alloc] initWithBytes:job->data length:job->length encoding:NSUTF8StringEncoding];
            if (!text) {
                job->error = "Clipboard text is not valid UTF-8";
                return;
            }
            [pasteboard clearContents];
            if (![pasteboard setString:text forType:NSPasteboardTypeString]) job->error = "Could not set clipboard text";
        } else if (job->operation == CLIPBOARD_TEXT) {
            NSString* text = [pasteboard stringForType:NSPasteboardTypeString];
            if (!text) {
                job->format = CLIPBOARD_EMPTY;
            } else if (!text.UTF8String) {
                job->error = "Could not encode clipboard text";
            } else {
                clipboard_copy(job, text.UTF8String, [text lengthOfBytesUsingEncoding:NSUTF8StringEncoding], CLIPBOARD_UTF8);
            }
        } else if (job->operation == CLIPBOARD_FILES) {
            NSArray* urls = [pasteboard readObjectsForClasses:@[[NSURL class]]
                options:@{NSPasteboardURLReadingFileURLsOnlyKey: @YES}];
            size_t total = 0;
            for (NSURL* url in urls) {
                const char* path = url.fileSystemRepresentation;
                if (!path) continue;
                size_t length = strlen(path);
                if (length == SIZE_MAX || total > SIZE_MAX - length - 1) {
                    job->error = "Clipboard file paths are too large";
                    return;
                }
                total += length + 1;
            }
            if (total == 0) {
                job->format = CLIPBOARD_EMPTY;
                return;
            }
            char* paths = clipboard_alloc(total);
            if (!paths) {
                job->error = "Out of memory";
                return;
            }
            char* cursor = paths;
            for (NSURL* url in urls) {
                const char* path = url.fileSystemRepresentation;
                if (!path) continue;
                size_t length = strlen(path);
                memcpy(cursor, path, length + 1);
                cursor += length + 1;
            }
            job->data = paths;
            job->length = total;
            job->format = CLIPBOARD_PATHS;
        } else {
            if (![pasteboard availableTypeFromArray:@[ NSPasteboardTypePNG, NSPasteboardTypeTIFF ]]) {
                job->format = CLIPBOARD_EMPTY;
                return;
            }
            NSData* png = [pasteboard dataForType:NSPasteboardTypePNG];
            if (!png) {
                NSImage* image = [[NSImage alloc] initWithPasteboard:pasteboard];
                NSData* tiff = image.TIFFRepresentation;
                NSBitmapImageRep* bitmap = tiff ? [NSBitmapImageRep imageRepWithData:tiff] : nil;
                png = bitmap ? [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}] : nil;
            }
            if (png) clipboard_copy(job, png.bytes, png.length, CLIPBOARD_BUFFER);
            else job->error = "Clipboard does not contain an image";
        }
    }
}

static napi_value PI_NAPI_CALL get_clipboard_file_paths(napi_env env, napi_callback_info info) {
    return queue_clipboard(env, info, CLIPBOARD_FILES);
}

PI_NAPI_EXPORT napi_value napi_register_module_v1(napi_env env, napi_value exports) {
    set_function_export(env, exports, "isModifierPressed", is_modifier_pressed);
    set_function_export(env, exports, "getDisplayRefreshRate", get_display_refresh_rate);
    set_function_export(env, exports, "getText", get_clipboard_text);
    set_function_export(env, exports, "setText", set_clipboard_text);
    set_function_export(env, exports, "getImage", get_clipboard_image);
    set_function_export(env, exports, "getFilePaths", get_clipboard_file_paths);
    return exports;
}
