/**
 * macOS WKWebView 输入法首击修复。
 *
 * WebKit Bug 219670：当输入法（中文/日文等）处于组合状态、可编辑元素有焦点时，
 * 第一次「轻点」按钮可能只收到 mouseup 而没有 mousedown，浏览器因此不产生 click。
 * 用户表现就是：输入文字后第一次点按钮没反应，第二次才生效。
 *
 * 这里在 mouseup 后发现没有对应的 mousedown 时，补发一个真正的 click；
 * 如果浏览器随后补发了 click，则取消合成，避免双击。
 */
const INTERACTIVE =
  "button, a, [role='button'], input[type='button'], input[type='submit'], label";

let installed = false;

export function installMacOSFirstClickFix(): void {
  if (installed) return;
  if (typeof window === "undefined") return;
  if (!/Mac/i.test(navigator.userAgent)) return;
  installed = true;

  let downSinceUp = false;
  let lastRealClickAt = 0;
  let lastSyntheticAt = 0;
  let pendingTimer: number | null = null;
  let syntheticDispatch = false;

  const interactiveFrom = (node: EventTarget | null): HTMLElement | null => {
    if (!(node instanceof Element)) return null;
    return (node.closest(INTERACTIVE) as HTMLElement | null) ?? null;
  };

  const cancelPending = () => {
    if (pendingTimer !== null) {
      window.clearTimeout(pendingTimer);
      pendingTimer = null;
    }
  };

  window.addEventListener(
    "mousedown",
    (event) => {
      // 合成 click 之后 WebKit 有时会补发迟到的 mousedown，忽略它。
      if (event.button === 0 && Date.now() - lastSyntheticAt < 140) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (event.button === 0) downSinceUp = true;
    },
    true,
  );

  window.addEventListener(
    "click",
    (event) => {
      if (syntheticDispatch) return;
      if (Date.now() - lastSyntheticAt < 140) {
        // 已经补发过 click，抑制迟到的真实 click，避免重复触发。
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      lastRealClickAt = Date.now();
      cancelPending();
    },
    true,
  );

  window.addEventListener(
    "mouseup",
    (event) => {
      if (event.button !== 0) return;
      // 正常点击有 mousedown；只有缺失 mousedown 的“轻点”才走补发逻辑。
      const hadDown = downSinceUp;
      downSinceUp = false;
      if (hadDown) return;

      const target =
        interactiveFrom(event.target) ??
        interactiveFrom(document.elementFromPoint(event.clientX, event.clientY));
      if (!target) return;

      const { clientX, clientY } = event;
      cancelPending();
      pendingTimer = window.setTimeout(() => {
        pendingTimer = null;
        // 浏览器已经补发了真实 click，不再重复。
        if (Date.now() - lastRealClickAt < 80) return;
        syntheticDispatch = true;
        target.dispatchEvent(
          new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            view: window,
            detail: 1,
            button: 0,
            buttons: 0,
            clientX,
            clientY,
          }),
        );
        syntheticDispatch = false;
        lastSyntheticAt = Date.now();
      }, 40);
    },
    true,
  );
}
