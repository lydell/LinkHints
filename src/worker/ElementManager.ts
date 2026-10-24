import type {
  ElementType,
  ElementTypes,
  HintMeasurements,
  Point,
  VisibleElement,
} from "../shared/hints";
import {
  Box,
  getElementFromPoint,
  getElementsFromPoint,
  getLabels,
  getVisibleBox,
  LAST_NON_WHITESPACE,
  log,
  NON_WHITESPACE,
  partition,
  SKIP_TEXT_ELEMENTS,
  walkTextNodes,
} from "../shared/main";
import type { Durations, Stats, TimeTracker } from "../shared/perf";
import {
  elementTypeSet,
  regex,
  selectorString,
  stringSet,
  tweakable,
  unsignedFloat,
  unsignedInt,
} from "../shared/tweakable";

const ATTRIBUTES_CLICKABLE = new Set<string>([
  // These are supposed to be used with a `role` attribute. In some GitHub
  // dropdowns some items only have this attribute hinting that they are
  // clickable, though.
  "aria-checked",
  "aria-selected",
  // Ember.
  "data-ember-action",
  // Bootstrap.
  "data-dismiss",
  // Twitter.
  "data-permalink-path",
  "data-image-url",
]);

const ATTRIBUTES_NOT_CLICKABLE = new Set<string>([
  // Google.
  "data-hveid",
]);

export const t = {
  // If `.getVisibleElements` is taking too long, skip remaining elements.
  // Chrome’s implementation of `document.elementFromPoint` is not optimized for
  // elements with thousands of children, which is rare in practice but present
  // in the link-monster demo.
  MAX_DURATION: unsignedInt(10e3),

  ELEMENT_TYPES_LOW_QUALITY: elementTypeSet(new Set(["clickable-event"])),

  // Give worse hints to selectable frames. They are usually very large by
  // nature, but not that commonly used. Also give worse hints to elements with
  // click listeners only. They often wrap text inputs, covering the hint for
  // the input.
  ELEMENT_TYPES_WORSE: elementTypeSet(
    new Set(["clickable-event", "selectable"])
  ),

  // Elements this many pixels high or taller always get their hint placed at the
  // very left edge.
  MIN_HEIGHT_BOX: unsignedFloat(110), // px

  // Avoid placing hints too far to the right side. The first non-empty text node
  // of an element does not necessarily have to come first, due to CSS. For
  // example, it is not uncommon to see menu items with a label to the left and a
  // number to the right. That number is usually positioned using `float: right;`
  // and due to how floats work it then needs to come _before_ the label in DOM
  // order. This avoids targeting such text.
  MAX_HINT_X_PERCENTAGE_OF_WIDTH: unsignedFloat(0.75),

  // Maximum area for elements with only click listeners. Elements larger than
  // this are most likely not clickable, and only used for event delegation.
  MAX_CLICKABLE_EVENT_AREA: unsignedFloat(1e6), // px

  PROTOCOLS_LINK: stringSet(
    new Set(
      [
        "http:",
        "https:",
        "ftp:",
        "chrome-extension:",
        "moz-extension:",
        // Firefox does not allow opening `file://` URLs in new tabs, but Chrome
        // does. Both allow _clicking_ them.
        // See: <https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/tabs/create>
        BROWSER === "chrome" ? "file:" : "",
      ].filter((string) => string !== "")
    )
  ),

  // http://w3c.github.io/aria/#widget_roles
  ROLES_CLICKABLE: stringSet(
    new Set([
      "button",
      "combobox",
      "checkbox",
      "link",
      "menuitem",
      "menuitemcheckbox",
      "menuitemradio",
      "option",
      "radio",
      "searchbox",
      "spinbutton",
      "switch",
      "tab",
      "textbox",
      // Omitted since they don’t seem useful to click:
      // "gridcell",
      // "progressbar",
      // "scrollbar",
      // "separator",
      // "slider",
      // "tabpanel",
      // Omitted since they result in a duplicate hint on GitHub, and I’ve never
      // seen use for them anywhere else (and it’s unclear if they really should
      // be treated as clickable or not):
      // "treeitem",
    ])
  ),

  // "true" indicates that contenteditable is on. Chrome also supports
  // "plaintext-only". There may be more modes in the future, such as "caret", so
  // it’s better to only list the values that indicate that an element _isn’t_
  // contenteditable.
  VALUES_NON_CONTENTEDITABLE: stringSet(
    new Set([
      // The default value. If a parent is contenteditable, it means that this
      // element is as well (and `element.isContentEditable` is true). But we only
      // want hints for the “root” contenteditable element.
      "inherit",
      // Explicitly turned off:
      "false",
    ])
  ),

  MIN_SIZE_FRAME: unsignedFloat(6), // px
  MIN_SIZE_TEXT_RECT: unsignedFloat(2), // px
  MIN_SIZE_ICON: unsignedFloat(10), // px

  ATTRIBUTES_CLICKABLE: stringSet(ATTRIBUTES_CLICKABLE),
  ATTRIBUTES_NOT_CLICKABLE: stringSet(ATTRIBUTES_NOT_CLICKABLE),

  // Find actual images as well as icon font images. Matches for example “Icon”,
  // “glyphicon”, “fa” and “fa-thumbs-up” but not “face or “alfa”.
  SELECTOR_IMAGE: selectorString(
    "img, svg, [class*='icon' i], [class~='fa'], [class^='fa-'], [class*=' fa-']"
  ),

  // `cm-` and `ͼ` are from CodeMirror. https://codemirror.net/6/
  // `mtk` is from the Monaco editor. https://www.typescriptlang.org/play
  REGEX_CLICKABLE_CLASS: regex(/\bcm-|ͼ|\bmtk/u),
};

export const tMeta = tweakable("ElementManager", t);

type Rejected = {
  isRejected: true;
  debug: {
    reason: string;
    [key: string]: unknown;
  };
};

// TODO: This is now stateless, so it does not need to be a class.
export default class ElementManager {
  makeStats(durations: Durations): Stats {
    return {
      url: window.location.href,
      numTotalElements: Array.from(this.getAllElements(document)).length,
      durations,
    };
  }

  *getAllElements(
    node: Document | HTMLElement | ShadowRoot
  ): Generator<HTMLElement, void, void> {
    const children =
      node instanceof ShadowRoot
        ? node.querySelectorAll("*")
        : // This call only takes 0–1 ms even on the single-page HTML
          // specification (which is huge!).
          node.getElementsByTagName("*");

    for (const child of children) {
      yield child as HTMLElement;

      const shadowRoot = getShadowRoot(child);
      if (shadowRoot !== null) {
        yield* this.getAllElements(shadowRoot);
      }
    }
  }

  getActiveElement(node: Document | ShadowRoot): HTMLElement | undefined {
    const { activeElement } = node;
    if (activeElement === null) {
      return undefined;
    }
    const shadowRoot = getShadowRoot(activeElement);
    if (shadowRoot !== null) {
      return this.getActiveElement(shadowRoot);
    }
    return activeElement as HTMLElement;
  }

  getVisibleElements(
    types: ElementTypes,
    viewports: Array<Box>,
    time: TimeTracker,
    passedCandidates?: Array<HTMLElement>
  ): {
    elements: Array<VisibleElement | undefined>;
    frames: Array<HTMLFrameElement | HTMLIFrameElement>;
    shadowRoots: Array<ShadowRoot>;
    timeLeft: number;
  } {
    const startTime = Date.now();

    const isUpdate = passedCandidates !== undefined;
    const prefix = `ElementManager#getVisibleElements${
      isUpdate ? " (update)" : ""
    }`;

    const candidates =
      passedCandidates !== undefined
        ? passedCandidates
        : this.getAllElements(document);
    const range = document.createRange();
    const deduper = new Deduper();

    const frames: Array<HTMLFrameElement | HTMLIFrameElement> = [];
    const shadowRoots: Array<ShadowRoot> = [];

    const maybeResults: Array<Rejected | VisibleElement> = Array.from(
      candidates,
      (element) => {
        time.start("loop:start");

        const shadowRoot = getShadowRoot(element);
        if (shadowRoot !== null) {
          shadowRoots.push(shadowRoot);
        }

        if (
          element instanceof HTMLIFrameElement ||
          element instanceof HTMLFrameElement
        ) {
          if (this.frameIsVisible(viewports, element)) {
            frames.push(element);
          }
          return {
            isRejected: true,
            debug: {
              reason: "frame",
            },
          };
        }

        const duration = Date.now() - startTime;
        if (duration > t.MAX_DURATION.value) {
          return {
            isRejected: true,
            debug: {
              reason: "slow",
              duration,
              max: t.MAX_DURATION.value,
              element,
            },
          };
        }

        const type: ElementType | undefined =
          types === "selectable"
            ? this.getElementTypeSelectable(element)
            : this.getElementType(element);

        if (type === undefined) {
          return {
            isRejected: true,
            debug: {
              reason: "no ElementType",
              element,
            },
          };
        }

        if (types !== "selectable" && !types.includes(type)) {
          return {
            isRejected: true,
            debug: {
              reason: "wrong ElementType",
              type,
              types,
              element,
            },
          };
        }

        // Ignore elements that are _sometimes_ natively clickable, that have
        // no click listeners and aren’t in the state where they _are_ clickable.
        if (type === "sometimes-clickable") {
          // `<label>` elements with no control.
          if (element instanceof HTMLLabelElement && element.control === null) {
            return {
              isRejected: true,
              debug: {
                reason: "<label> with no control and no click listeners",
                element,
              },
            };
          }

          switch (element.localName) {
            // `<details>` is clickable if it has no `<summary>` child.
            case "details":
              for (const child of element.children) {
                if (child.localName === "summary") {
                  return {
                    isRejected: true,
                    debug: {
                      reason: "<details> with <summary> child",
                      element,
                    },
                  };
                }
              }
              break;

            // `<summary>` is clickable if it is the first `<summary>` child of a `<details>`.
            case "summary": {
              if (element.parentElement?.localName !== "details") {
                return {
                  isRejected: true,
                  debug: {
                    reason: "<summary> not in <details>",
                    element,
                  },
                };
              }
              let firstSummary = undefined;
              for (const child of element.parentElement.children) {
                if (child.localName === "summary") {
                  firstSummary = child;
                  break;
                }
              }
              if (firstSummary !== element) {
                return {
                  isRejected: true,
                  debug: {
                    reason: "<summary> not first <summary> child of <details>",
                    element,
                  },
                };
              }
              break;
            }
          }
        }

        time.start("loop:measurements");
        const measurements = getMeasurements(
          element,
          type,
          viewports,
          range,
          time
        );

        if ("isRejected" in measurements) {
          return {
            isRejected: true,
            debug: {
              reason: "no measurements",
              type,
              element,
              viewports,
              inner: measurements.debug,
            },
          };
        }

        time.start("loop:visibleElement");
        const visibleElement: VisibleElement = {
          element,
          type,
          measurements,
        };

        time.start("loop:dedupe");
        // In selectable mode we need to be able to select `<label>` text, and
        // click listeners aren't taken into account at all, so skip the deduping.
        // Also, a paragraph starting with an inline element shouldn't be deduped
        // away – both should be selectable.
        if (types !== "selectable") {
          deduper.add(visibleElement);
        }

        return visibleElement;
      }
    );

    log("log", prefix, "results (including rejected)", maybeResults);

    time.start("check duration");
    const slow = maybeResults.filter(
      (result) => "isRejected" in result && result.debug.reason === "slow"
    ).length;
    if (slow > 0) {
      log("warn", prefix, `Skipped ${slow} element(s) due to timeout`, {
        duration: Date.now() - startTime,
        max: t.MAX_DURATION.value,
      });
    }

    time.start("filter");
    const results = maybeResults.map((result) =>
      "isRejected" in result || deduper.rejects(result) ? undefined : result
    );

    const timeLeft = t.MAX_DURATION.value - (Date.now() - startTime);
    return { elements: results, frames, shadowRoots, timeLeft };
  }

  frameIsVisible(
    viewports: Array<Box>,
    element: HTMLFrameElement | HTMLIFrameElement
  ): boolean {
    if (
      // Needed on reddit.com. There's a Google Ads iframe where
      // `contentWindow` is null.
      element.contentWindow === null
    ) {
      return false;
    }

    const rect = element.getBoundingClientRect();
    const box = getVisibleBox(rect, viewports);

    // Frames are slow to visit. Gmail has ~10 weird frames that are super
    // small. Not sure what they do. But not visiting those saves around ~80ms
    // on my machine.
    if (
      box === undefined ||
      box.width < t.MIN_SIZE_FRAME.value ||
      box.height < t.MIN_SIZE_FRAME.value
    ) {
      return false;
    }

    const elementsAtPoint = getElementsFromPoint(
      element,
      Math.round(rect.x + rect.width / 2),
      Math.round(rect.y + rect.height / 2)
    );

    // Make sure that the frame is visible – for example, not `visibility:
    // hidden`. Frames are generally quite large and might be partially
    // covered at different spots, but we can’t know if those spots cover
    // links or not.
    return elementsAtPoint.includes(element);
  }

  getElementType(element: HTMLElement): ElementType | undefined {
    if (isDisabled(element)) {
      return undefined;
    }

    switch (element.localName) {
      case "a":
        return element instanceof HTMLAnchorElement
          ? getLinkElementType(element)
          : undefined;
      case "button":
      case "select":
      case "audio":
      case "video":
        return "clickable";
      case "input":
        return element instanceof HTMLInputElement && element.type !== "hidden"
          ? "clickable"
          : undefined;
      // Twitter and DuckDuckGo have useless click handlers on the `<form>`
      // around their search inputs, whose hints end up below the hint of the
      // input. It feels like `<form>`s are never relevant to click, so exclude
      // them.
      case "form":
        return undefined;
      case "textarea":
        return "textarea";
      default: {
        const document = element.ownerDocument;

        // Even `<html>` and `<body>` can be contenteditable. That trumps all
        // the below types.
        // Note: For SVG elements, `.contentEditable` is `undefined`.
        if (
          element.contentEditable !== undefined &&
          !t.VALUES_NON_CONTENTEDITABLE.value.has(element.contentEditable)
        ) {
          return "textarea";
        }

        // `<html>` and `<body>` might have click listeners or role attributes
        // etc., but we never want hints for them.
        if (element === document.documentElement || element === document.body) {
          return undefined;
        }

        const role = element.getAttribute("role");
        if (role !== null && t.ROLES_CLICKABLE.value.has(role)) {
          return "clickable";
        }

        if (t.REGEX_CLICKABLE_CLASS.value.test(element.className)) {
          return "clickable";
        }

        // "clickable-event" matched in the next `if` is the lowest quality and
        // has the biggest risk of false positives. Make sure that some of them
        // don’t get hints.
        if (
          Array.from(t.ATTRIBUTES_NOT_CLICKABLE.value).some((attr) =>
            element.hasAttribute(attr)
          )
        ) {
          return undefined;
        }

        if (
          Array.from(t.ATTRIBUTES_CLICKABLE.value).some((attr) =>
            element.hasAttribute(attr)
          )
        ) {
          return "clickable-event";
        }

        // Match sometimes clickable elements last so that such elements with
        // click listeners are matched as clickable.
        switch (element.localName) {
          case "details":
          case "summary":
          case "label":
            return "sometimes-clickable";
        }

        return undefined;
      }
    }
  }

  getElementTypeSelectable(element: HTMLElement): ElementType | undefined {
    // A shadow host element usually has 0 children, but it _can_ have children,
    // although they are never displayed. So it never makes sense to consider
    // shadow hosts selectable.
    if (isDisabled(element) || getShadowRoot(element) !== null) {
      return undefined;
    }

    switch (element.localName) {
      // Always consider the following elements as selectable, regardless of their
      // children, since they have special context menu items. A
      // `<canvas><p>fallback</p></canvas>` could be considered a wrapper element
      // and be skipped otherwise. Making frames selectable also allows Chrome
      // users to scroll frames using the arrow keys. It would be convenient to
      // give frames hints during regular click hints mode for that reason, but
      // unfortunately for example Twitter uses iframes for many of its little
      // widgets/embeds which would result in many unnecessary/confusing hints.
      case "a":
      case "audio":
      case "button":
      case "select":
      case "textarea":
      case "video":
        return "clickable";
      case "input":
        return element instanceof HTMLInputElement && element.type !== "hidden"
          ? "clickable"
          : undefined;
      case "canvas":
      case "embed":
      case "frame":
      case "iframe":
      case "img":
      case "object":
      case "pre":
      case "svg":
        return "selectable";
      default: {
        // If an element has no child _elements_ (but possibly child text nodes),
        // consider it selectable. This allows focusing `<div>`-based "buttons"
        // with only a background image as icon inside. It also catches many
        // elements with text without having to iterate through all child text
        // nodes.
        if (element.childElementCount === 0 && element instanceof HTMLElement) {
          return "selectable";
        }

        // If the element has at least one immediate non-blank text node, consider
        // it selectable. If an element contains only other elements, whitespace
        // and comments it is a "wrapper" element that would just cause duplicate
        // hints.
        for (const node of element.childNodes) {
          if (node instanceof Text && NON_WHITESPACE.test(node.data)) {
            return "selectable";
          }
        }
        return undefined;
      }
    }
  }
}

// Attempt to remove hints that do the same thing as some other element
// (`<label>`–`<input>` pairs) or hints that are most likely false positives
// (`<div>`s with click listeners wrapping a `<button>`).
class Deduper {
  positionMap = new Map<string, Array<VisibleElement>>();

  rejected = new Set<HTMLElement>();

  add(visibleElement: VisibleElement): void {
    const { element } = visibleElement;

    // Exclude `<label>` elements whose associated control has a hint.
    const labels = getLabels(element);
    if (labels !== undefined) {
      for (const label of labels) {
        this.rejected.add(label);
      }
    }

    const key = hintPositionKey(visibleElement.measurements);
    const elements = this.positionMap.get(key);

    if (elements === undefined) {
      this.positionMap.set(key, [visibleElement]);
      return;
    }

    elements.push(visibleElement);

    const [bad, good] = partition(elements, ({ type }) =>
      t.ELEMENT_TYPES_LOW_QUALITY.value.has(type)
    );

    // If hints are positioned in the exact same spot, reject those of low
    // quality (for example those that only have click listeners and nothing
    // else) since they are likely just noise. Many `<button>`s and `<a>`s on
    // Twitter and Gmail are wrapped in `<div>`s with click listeners. And on
    // GitHub there are dropdown menus near the top where the hint for the
    // `<summary>` elements that open them are covered by the hint for a
    // `<details>` element with a click listener that doesn't do anything when
    // clicked.
    if (bad.length > 0) {
      if (good.length > 0) {
        // If there are high quality elements, reject all low quality ones.
        for (const { element: badElement } of bad) {
          this.rejected.add(badElement);
        }
      } else {
        // Otherwise keep the best of the worst.
        const sorted = bad.slice().sort(
          (a, b) =>
            // Prefer elements with higher weight.
            b.measurements.weight - a.measurements.weight
        );
        for (const { element: badElement } of sorted.slice(1)) {
          this.rejected.add(badElement);
        }
      }
    }
  }

  rejects({ element }: VisibleElement): boolean {
    return this.rejected.has(element);
  }
}

function hintPositionKey(measurements: HintMeasurements): string {
  return [
    Math.round(measurements.x).toString(),
    Math.round(measurements.y).toString(),
    measurements.align,
  ].join(",");
}

function getMeasurements(
  element: HTMLElement,
  elementType: ElementType,
  viewports: Array<Box>,
  // The `range` is passed in since it is faster to re-use the same one than
  // creating a new one for every element candidate.
  range: Range,
  time: TimeTracker
): HintMeasurements | Rejected {
  // If an inline `<a>` wraps a block `<div>`, the link gets three rects. The
  // first and last have 0 width. The middle is the "real" one. Remove the
  // "empty" ones, so that the link is considered a "card" and not a
  // line-wrapped text link.
  time.start("measurements:rects");
  const allRects = Array.from(element.getClientRects());
  const filteredRects = allRects.filter(
    (rect) =>
      rect.width >= t.MIN_SIZE_TEXT_RECT.value &&
      rect.height >= t.MIN_SIZE_TEXT_RECT.value
  );
  // For links with only floated children _all_ rects might have 0 width/height.
  // In that case, use the "empty" ones after all. Floated children is handled
  // further below.
  const rects = filteredRects.length > 0 ? filteredRects : allRects;

  // Ignore elements with only click listeners that are really large. These are
  // most likely not clickable, and only used for event delegation.
  time.start("measurements:large-clickable");
  if (elementType === "clickable-event" && rects.length === 1) {
    if (area(rects[0]) > t.MAX_CLICKABLE_EVENT_AREA.value) {
      return {
        isRejected: true,
        debug: {
          reason: "element with only click listeners that is really large",
          rect: rects[0],
          max: t.MAX_CLICKABLE_EVENT_AREA.value,
        },
      };
    }
  }

  time.start("measurements:offsets");
  const [offsetX, offsetY] = viewports.reduceRight(
    ([x, y], viewport) => [x + viewport.x, y + viewport.y],
    [0, 0]
  );

  time.start("measurements:visibleBoxes");
  const visibleBoxes = Array.from(rects)
    .flatMap((rect) => getVisibleBox(rect, viewports) ?? [])
    // Remove `offsetX` and `offsetY` to turn `x` and `y` back to the coordinate
    // system of the current frame. This is so we can easily make comparisons
    // with other rects of the frame.
    .map((box) => ({ ...box, x: box.x - offsetX, y: box.y - offsetY }));

  time.start("measurements:noVisibleBoxes");
  if (visibleBoxes.length === 0) {
    // If there’s only one rect and that rect has no width it means that all
    // children are floated or absolutely positioned (and that `element` hasn’t
    // been made to “contain” the floats). For example, a link in a menu could
    // contain a span of text floated to the left and an icon floated to the
    // right. Those are still clickable. So return the measurements of one of
    // the children instead. At least for now we just pick the first (in DOM
    // order), but there might be a more clever way of doing it.
    if (rects.length === 1) {
      const rect = rects[0];
      if (rect.width === 0) {
        for (const child of element.children) {
          const measurements = getMeasurements(
            child as HTMLElement,
            elementType,
            viewports,
            range,
            time
          );
          if (!("isRejected" in measurements)) {
            return measurements;
          }
        }
      }
    }

    return {
      isRejected: true,
      debug: {
        reason: "no visibleBoxes",
        rects,
      },
    };
  }

  const hintPoint =
    rects.length === 1
      ? getSingleRectPoint({
          element,
          elementType,
          rect: rects[0],
          visibleBox: visibleBoxes[0],
          viewports,
          range,
          time,
        })
      : getMultiRectPoint({ element, visibleBoxes, viewports, range, time });

  const maxX = Math.max(...visibleBoxes.map((box) => box.x + box.width));

  // Check that the element isn’t covered. A little bit expensive, but totally
  // worth it since it makes hints in fixed menus so much easier find.
  // If this runs in a frame, the element can still be covered by something in a
  // parent frame, but it's not worth the trouble to try and check that.
  const nonCoveredPoint = getNonCoveredPoint(element, {
    x: Math.round(hintPoint.x),
    y: Math.round(hintPoint.y),
    maxX,
    time,
  });

  time.start("measurements:noNonCoveredPoint");
  if (nonCoveredPoint === undefined) {
    // Putting a large `<input type="file">` inside a smaller wrapper element
    // with `overflow: hidden;` seems to be a common pattern, used both on
    // addons.mozilla.org and <https://blueimp.github.io/jQuery-File-Upload/>.
    if (
      element instanceof HTMLInputElement &&
      element.type === "file" &&
      element.parentNode instanceof HTMLElement &&
      area(element.parentNode.getBoundingClientRect()) < area(rects[0])
    ) {
      const measurements = getMeasurements(
        element.parentNode,
        elementType,
        viewports,
        range,
        time
      );
      return "isRejected" in measurements
        ? {
            ...measurements,
            debug: {
              reason: "wrapped file input without nonCoveredPoint",
              inner: measurements.debug,
            },
          }
        : measurements;
    }

    // CodeMirror editor uses a tiny hidden textarea positioned at the caret.
    // Targeting those are the only reliable way of focusing CodeMirror
    // editors, and doing so without moving the caret.
    // <https://codemirror.net/demo/complete.html>
    if (
      !(
        element.localName === "textarea" &&
        // Use `element.clientWidth` instead of `pointBox.width` because the
        // latter includes the width of the borders of the textarea, which are
        // unreliable.
        element.clientWidth <= 1
      )
    ) {
      return {
        isRejected: true,
        debug: {
          reason: "no nonCoveredPoint",
          visibleBoxes,
          hintPoint,
          maxX,
        },
      };
    }
  }

  time.start("measurements:end");
  const { x, y } = nonCoveredPoint === undefined ? hintPoint : nonCoveredPoint;

  // Where to place the hint and the weight of the element.
  return {
    x: x + offsetX,
    y: y + offsetY,
    align: hintPoint.align,
    maxX: maxX + offsetX,
    weight: hintWeight(elementType, visibleBoxes),
    debug: hintPoint.debug,
  };
}

function getSingleRectPoint({
  element,
  elementType,
  rect,
  visibleBox,
  viewports,
  range,
  time,
}: {
  element: HTMLElement;
  elementType: ElementType;
  rect: ClientRect;
  visibleBox: Box;
  viewports: Array<Box>;
  range: Range;
  time: TimeTracker;
}): Point {
  // Always put hints for "tall" elements at the left-center edge – except in
  // selectable mode (long paragraphs). Then it is nicer to put the marker at
  // the start of the text.
  // Also do not look for text nodes or images in `<textarea>` (which does have
  // hidden text nodes) and `contenteditable` elements, since it looks nicer
  // always placing the hint at the edge for such elements. Usually they are
  // tall enough to have their hint end up there. This ensures the hint is
  // _always_ placed there for consistency.
  time.start("getSingleRectPoint:tall");
  if (
    elementType === "textarea" ||
    (elementType !== "selectable" && rect.height >= t.MIN_HEIGHT_BOX.value)
  ) {
    return {
      ...getXY(visibleBox),
      align: "left",
      debug: `getSingleRectPoint tall (elementType: ${elementType}, height: ${rect.height})`,
    };
  }

  function isAcceptable(point: Point): boolean {
    return isWithin(point, visibleBox);
  }

  // Try to place the hint at the text of the element.
  // Don’t try to look for text nodes in `<select>` elements. There
  // _are_ text nodes inside the `<option>` elements and their rects _can_ be
  // measured, but if the dropdown opens _upwards_ the `elementAtPoint` check
  // will fail. An example is the signup form at <https://www.facebook.com/>.
  // Also, ignore fallback content inside `<canvas>`, `<audio>` and `<video>`.
  time.start("getSingleRectPoint:textPoint");
  if (!SKIP_TEXT_ELEMENTS.has(element.localName)) {
    const textPoint = getBestNonEmptyTextPoint({
      element,
      elementRect: rect,
      viewports,
      isAcceptable,
      preferTextStart: elementType === "selectable",
      range,
    });

    if (textPoint !== undefined) {
      return {
        ...textPoint,
        debug: `getSingleRectPoint textPoint: ${textPoint.debug}`,
      };
    }
  }

  // Try to place the hint near an image. Many buttons have just an icon and no
  // (visible) text.
  time.start("getSingleRectPoint:imagePoint");
  const imagePoint = getFirstImagePoint(element, viewports);
  if (
    imagePoint !== undefined &&
    // For images that are taller than the element, allow the point to be
    // outside the rects. It's common to find `p > a > img` where the `<a>` is
    // just a regular inline element with the `<img>` sticking out the top.
    (isAcceptable(imagePoint.point) || rect.height < imagePoint.rect.height)
  ) {
    return {
      ...imagePoint.point,
      debug: `getSingleRectPoint imagePoint: ${imagePoint.point.debug}`,
    };
  }

  // Checkboxes and radio buttons are typically small and we don't want to cover
  // them with the hint.
  time.start("getSingleRectPoint:checkbox/radio");
  if (
    element instanceof HTMLInputElement &&
    (element.type === "checkbox" || element.type === "radio")
  ) {
    return {
      ...getXY(visibleBox),
      align: "right",
      debug: "getSingleRectPoint checkbox/radio",
    };
  }

  // Take border and padding into account. This is nice since it places the hint
  // nearer the placeholder in `<input>` elements and nearer the text in `<input
  // type="button">` and `<select>`.
  time.start("getSingleRectPoint:borderAndPaddingPoint");
  if (element.localName === "input" || element.localName === "select") {
    const borderAndPaddingPoint = getBorderAndPaddingPoint(
      element,
      rect,
      visibleBox
    );
    if (isAcceptable(borderAndPaddingPoint)) {
      return {
        ...borderAndPaddingPoint,
        debug: `getSingleRectPoint borderAndPaddingPoint (localName: ${element.localName}): ${borderAndPaddingPoint.debug}`,
      };
    }
  }

  time.start("getSingleRectPoint:default");
  return {
    ...getXY(visibleBox),
    align: "left",
    debug: "getSingleRectPoint default",
  };
}

function getMultiRectPoint({
  element,
  visibleBoxes,
  viewports,
  range,
  time,
}: {
  element: HTMLElement;
  visibleBoxes: Array<Box>;
  viewports: Array<Box>;
  range: Range;
  time: TimeTracker;
}): Point {
  function isAcceptable(point: Point): boolean {
    return visibleBoxes.some((box) => isWithin(point, box));
  }

  time.start("getMultiRectPoint:textPoint");
  const textPoint = getBestNonEmptyTextPoint({
    element,
    elementRect: element.getBoundingClientRect(),
    viewports,
    isAcceptable,
    preferTextStart: true,
    range,
  });
  if (textPoint !== undefined) {
    return {
      ...textPoint,
      debug: `getMultiRectPoint textPoint: ${textPoint.debug}`,
    };
  }

  time.start("getMultiRectPoint:default");
  const minX = Math.max(...visibleBoxes.map((box) => box.x));
  const minY = Math.min(...visibleBoxes.map((box) => box.y));
  // Find the box closest to the top-left corner.
  const sortedBoxes = visibleBoxes
    .slice()
    .sort(
      (a, b) =>
        Math.hypot(a.x - minX, a.y - minY) - Math.hypot(b.x - minX, b.y - minY)
    );
  const closest = sortedBoxes[0];

  return {
    x: closest.x,
    y: closest.y + closest.height / 2,
    align: "right",
    debug: "getMultiRectPoint default",
  };
}

function getFirstImagePoint(
  element: HTMLElement,
  viewports: Array<Box>
): { point: Point; rect: ClientRect } | undefined {
  const images = [
    // First try to find an image _child._ For example, <button
    // class="icon-button"><img></button>`. (This button should get the hint at
    // the image, not at the edge of the button.)
    ...element.querySelectorAll<HTMLElement>(t.SELECTOR_IMAGE.value),
    // Then, see if the element itself is an image. For example, `<button
    // class="Icon Icon-search"></button>`. The element itself can also be an
    // `<img>` due to the `float` case in `getMeasurements`.
    ...(element.matches(t.SELECTOR_IMAGE.value) ? [element] : []),
  ];

  // Some buttons on Twitter have two icons inside – one shown, one hidden (and
  // it toggles between them based on if the button is active or not). At least
  // for now we just pick the first image (in DOM order) that gets a
  // `visibleBox`, but there might be a more clever way of doing it.
  for (const image of images) {
    const rect = image.getBoundingClientRect();
    const visibleBox = getVisibleBox(rect, viewports);

    if (visibleBox !== undefined) {
      const borderAndPaddingPoint = getBorderAndPaddingPoint(
        image,
        rect,
        visibleBox
      );
      return {
        point: {
          // The image might have padding around it.
          ...borderAndPaddingPoint,
          align: rect.height >= t.MIN_HEIGHT_BOX.value ? "left" : "right",
          debug: `getFirstImagePoint borderAndPaddingPoint: ${borderAndPaddingPoint.debug}`,
        },
        rect,
      };
    }
  }

  return undefined;
}

function getBorderAndPaddingPoint(
  element: HTMLElement,
  rect: ClientRect,
  visibleBox: Box
): Point {
  const computedStyle = window.getComputedStyle(element);

  const left =
    parseFloat(computedStyle.getPropertyValue("border-left-width")) +
    parseFloat(computedStyle.getPropertyValue("padding-left")) +
    parseFloat(computedStyle.getPropertyValue("text-indent"));

  return {
    ...getXY(visibleBox),
    x: rect.left + left,
    align:
      element instanceof HTMLInputElement &&
      (element.type === "file" ||
        (element.type === "image" && element.src !== ""))
        ? "left"
        : "right",
    debug: `getBorderAndPaddingPoint default/only (left: ${left})`,
  };
}

function getNonCoveredPoint(
  element: HTMLElement,
  {
    x,
    y,
    maxX,
    time,
  }: { x: number; y: number; maxX: number; time: TimeTracker }
): { x: number; y: number } | undefined {
  time.start("getNonCoveredPoint:getElementFromPoint");
  const elementAtPoint = getElementFromPoint(element, x, y);

  // (x, y) is off-screen.
  if (elementAtPoint === undefined) {
    return undefined;
  }

  // `.contains` also checks `element === elementAtPoint`.
  time.start("getNonCoveredPoint:contains");
  if (element.contains(elementAtPoint)) {
    return { x, y };
  }

  time.start("getNonCoveredPoint:getBoundingClientRect");
  // If we found something inside an SVG but not looking for an SVG element,
  // then look to the right of the actual SVG container (such as an icon),
  // rather than at the right of some random path inside the SVG.
  const parent =
    element instanceof HTMLElement &&
    elementAtPoint instanceof SVGElement &&
    elementAtPoint.ownerSVGElement !== null
      ? elementAtPoint.ownerSVGElement
      : elementAtPoint;
  const rect = parent.getBoundingClientRect();

  time.start("getNonCoveredPoint:attempt2");
  const newX = Math.round(rect.right + 1);

  // Try once to the right of the covering element (if it doesn't cover all the
  // way to the right of `element`). For example, there could be an absolutely
  // positioned search icon at the left of an `<input>`. Just trying once to the
  // right seemed to be a good tradeoff between correctness and performance in
  // the VimFx add-on.
  if (newX > x && newX <= maxX) {
    const elementAtPoint2 = getElementFromPoint(element, newX, y);

    if (elementAtPoint2 !== undefined && element.contains(elementAtPoint2)) {
      return { x: newX, y };
    }
  }

  return undefined;
}

// Try to find the best piece of text to place the hint at. This is difficult,
// since lots of types of elements end up here: Everything from simple text
// links to "cards" with titles, subtitles, badges and price tags. See the
// inline comments for more details.
function getBestNonEmptyTextPoint({
  element,
  elementRect,
  viewports,
  isAcceptable,
  preferTextStart = false,
  range,
}: {
  element: HTMLElement;
  elementRect: ClientRect;
  viewports: Array<Box>;
  isAcceptable: (point: Point) => boolean;
  preferTextStart: boolean;
  range: Range;
}): Point | undefined {
  const align = "right";

  // This goes through _all_ text nodes inside the element. That sounds
  // expensive, but in reality I have not noticed this to slow things down. Note
  // that `range.selectNodeContents(element); range.getClientRects()` might seem
  // easier to use, but it takes padding and such of child elements into
  // account. Also, it would count leading visible whitespace as the first
  // character.
  const rects = [];
  for (const textNode of walkTextNodes(element)) {
    const start = textNode.data.search(NON_WHITESPACE);
    const end = textNode.data.search(LAST_NON_WHITESPACE);
    if (start >= 0 && end >= 0) {
      range.setStart(textNode, start);
      range.setEnd(textNode, end + 1);
      for (const rect of range.getClientRects()) {
        const point: Point = {
          ...getXY(rect),
          align,
          debug: "getBestNonEmptyTextPoint intermediate",
        };
        // Make sure that the text is inside the element.
        if (rect.height > 0 && isAcceptable(point)) {
          rects.push(rect);
        }
      }
    }
  }

  if (rects.length === 0) {
    return undefined;
  }

  // In selectable mode, prefer placing the hint at the start of the text
  // (visually) rather than at the most eye-catching text. Also used for
  // line-wrapped links, where the hint should be at the start of the link (if
  // possible), not at the left-most part of it:
  //
  //     text text text [F]link
  //     link text text
  //
  // Unfortunately it is very difficult to tell apart wrapped lines and lines
  // with `<sup>`, so we do some heuristics.
  if (preferTextStart) {
    // We usually prefer the top line (for wrapped text). (If multiple rects are
    // at the same y coordinate, choose the left-most.)
    const topMostRect = rects.reduce((a, b) =>
      b.top < a.top ? b : b.top === a.top && b.left < a.left ? b : a
    );

    // But that might be a `<sup>` – then we want don’t want the hint to be at
    // the `<sup>`, it should be at the start of the text. So also look for the
    // left-most rect. (Multiple lines might touch the same left-most
    // x-coordinate; choose the top-most of those.)
    const leftMostRect = rects.reduce((a, b) =>
      b.left < a.left ? b : b.left === a.left && b.top < a.top ? b : a
    );

    const xDistance = topMostRect.left - leftMostRect.left;
    const yDistance = leftMostRect.top - topMostRect.top;

    const rectsOverlapVertically = leftMostRect.top < topMostRect.bottom;

    // Prefer the top-most rect, but if they overlap vertically (which indicates
    // we might have a `<sup>` (or `<sub>` at the start of a sentence)), prefer
    // the one closest to the top-left corner.
    const rect =
      rectsOverlapVertically && xDistance > yDistance
        ? leftMostRect
        : topMostRect;

    return {
      ...getXY(rect),
      align,
      debug: "getBestNonEmptyTextPoint preferTextStart",
    };
  }

  // Prefer the tallest one. In case of a tie, prefer the left-most one.
  const largestRect = rects.reduce((a, b) =>
    b.height > a.height ? b : b.height === a.height && b.left < a.left ? b : a
  );

  // There could be smaller text just to the left of the tallest text. It feels
  // more natural to be looking for the tallest _line_ rather than the tallest
  // piece of text and place the hint at the beginning of the line.
  const sameLineRects = rects.filter(
    (rect) => rect.top < largestRect.bottom && rect.bottom > largestRect.top
  );

  // Prefer the left-most part of the line. In case of a tie, prefer the
  // top-most one.
  const leftMostRect = sameLineRects.reduce((a, b) =>
    b.left < a.left ? b : b.left === a.left && b.top < a.top ? b : a
  );

  // If the text of the element is a single line and there's room to the left of
  // the text for an icon, look for an icon (image) and place the hint there
  // instead. It is common to have a little icon before the text of buttons.
  // This avoids covering the icon with the hint.
  const isSingleLine = sameLineRects.length === rects.length;
  if (
    isSingleLine &&
    // There’s space for an image to the left.
    leftMostRect.left >= elementRect.left + t.MIN_SIZE_ICON.value
  ) {
    const imagePoint = getFirstImagePoint(element, viewports);
    if (
      imagePoint !== undefined &&
      // The image is further to the left than the text.
      imagePoint.point.x < leftMostRect.left &&
      // The image is on the same line as the text.
      imagePoint.rect.top < leftMostRect.bottom &&
      imagePoint.rect.bottom > leftMostRect.top &&
      isAcceptable(imagePoint.point)
    ) {
      return {
        ...imagePoint.point,
        debug: `getBestNonEmptyTextPoint imagePoint: ${imagePoint.point.debug}`,
      };
    }
  }

  return {
    ...getXY(leftMostRect),
    align,
    debug: "getBestNonEmptyTextPoint default",
  };
}

function isWithin(point: Point, box: Box): boolean {
  return (
    point.x >= box.x &&
    point.x <= box.x + box.width * t.MAX_HINT_X_PERCENTAGE_OF_WIDTH.value &&
    point.y >= box.y &&
    // Use `<`, not `<=`, since a point at `box.y + box.height` is located at
    // the first pixel _below_ the box.
    point.y < box.y + box.height
  );
}

function getXY(passedBox: Box | ClientRect): { x: number; y: number } {
  // Chrome and Firefox _do_ support `.x` and `.y` on ClientRects (aka
  // DOMRects), but TypeScript does not include them.
  const box = passedBox as Box;
  return {
    x: box.x,
    y: box.y + box.height / 2,
  };
}

function area(rect: ClientRect): number {
  return rect.width * rect.height;
}

function hintWeight(
  elementType: ElementType,
  visibleBoxes: Array<Box>
): number {
  // Use the height as the weight. In a list of links, all links will then get
  // the same weight, since they have the same weight. (They’re all as important
  // as the other.) A multiline link gets the height of one of its lines as
  // weight. But use the width as weight if it is smaller so that very tall but
  // not very wide elements aren’t over powered.
  // If there are a bunch boxes next to each other with seemingly the same size
  // (and no other clickable elements around) the first box should get the first
  // hint chars as a hint, the second should get the second hint char, and so
  // on. However, the sizes of the boxes can differ ever so slightly (by less
  // than 1px). So round the weight to make the order more predictable.
  const weight = Math.round(
    Math.min(
      Math.max(...visibleBoxes.map((box) => box.width)),
      Math.max(...visibleBoxes.map((box) => box.height))
    )
  );

  // Use logarithms too make the difference between small and large elements
  // smaller. Instead of an “image card” being 10 times heavier than a
  // navigation link, it’ll only be about 3 times heavier. Give worse hints to
  // some types by using a logarithm with a higher base. A tall element (1080px)
  // gets a weight slightly smaller than that of a small link (12px high).
  const lg = t.ELEMENT_TYPES_WORSE.value.has(elementType)
    ? Math.log10
    : Math.log2;

  return Math.max(1, lg(weight));
}

function getLinkElementType(element: HTMLAnchorElement): ElementType {
  const hrefAttr = element.getAttribute("href");
  return (
    // Exclude `<a>` tags used as buttons.
    typeof hrefAttr === "string" &&
      hrefAttr !== "" &&
      hrefAttr !== "#" &&
      // Exclude `javascript:`, `mailto:`, `tel:` and other protocols that
      // don’t make sense to open in a new tab.
      t.PROTOCOLS_LINK.value.has(element.protocol)
      ? "link"
      : "clickable"
  );
}

function isDisabled(element: HTMLElement): boolean {
  // @ts-expect-error Not all HTMLElements have the `disabled` property, but for performance we don’t check.
  return element.disabled === true;
}

function getShadowRoot(element: Element): ShadowRoot | null {
  return element instanceof HTMLElement
    ? BROWSER === "firefox"
      ? element.openOrClosedShadowRoot
      : browser.dom.openOrClosedShadowRoot(element)
    : null;
}
