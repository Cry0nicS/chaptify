import type {Ref, WatchSource} from "vue";
import {watch} from "vue";

/**
 * Moves keyboard focus to `target` each time `source` turns truthy, once the DOM has it. The
 * browser scrolls a focused element into view, so the panel that replaced the form, or the error
 * under it, is on screen and is where the keyboard continues. The target needs `tabindex="-1"`.
 */
export const useFocusOn = (source: WatchSource<unknown>, target: Ref<HTMLElement | null>) => {
    watch(
        source,
        (value) => {
            if (value) {
                target.value?.focus();
            }
        },
        {flush: "post"}
    );
};
