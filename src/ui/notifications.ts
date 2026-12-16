let toastTimer: number | null = null;

export function announceSR(message: string): void {
  const doc = document as Document & { ariaNotify?: (text: string) => void };
  if (typeof doc.ariaNotify === 'function') {
    doc.ariaNotify(message);
    return;
  }
  const live = document.getElementById('sr-live');
  if (!live) return;
  live.textContent = '';
  requestAnimationFrame(() => {
    live.textContent = message;
  });
}

export function showToast(message: string, durationMs = 2600): void {
  const toastEl = document.getElementById('toast-popover') as HTMLElement | null;
  const textEl = document.getElementById('toast-text');
  if (!toastEl || !textEl) return;

  // Suppress toast while a modal dialog is open so focus/inert is respected
  if (document.querySelector('dialog[open]')) {
    announceSR(message);
    return;
  }

  textEl.textContent = message;
  announceSR(message);

  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }

  try {
    if (typeof toastEl.showPopover === 'function') {
      toastEl.showPopover();
    } else {
      toastEl.classList.add(':popover-open');
    }
  } catch {
    // Already open in top layer
  }

  if (durationMs > 0) {
    toastTimer = window.setTimeout(() => {
      // Do not dismiss while keyboard focus is inside the toast
      if (toastEl.contains(document.activeElement)) return;
      hideToast();
    }, durationMs);
  }
}

export function hideToast(): void {
  const toastEl = document.getElementById('toast-popover') as HTMLElement | null;
  if (!toastEl) return;
  try {
    if (typeof toastEl.hidePopover === 'function') {
      toastEl.hidePopover();
    } else {
      toastEl.classList.remove(':popover-open');
    }
  } catch {
    // Already hidden
  }
}

export function setupDialogPolyfills(): void {
  // Progressive enhancement for browsers missing <dialog closedby="any">
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e: PointerEvent, dialog: HTMLDialogElement) => {
      const r = dialog.getBoundingClientRect();
      return (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      );
    };

    for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = outside(e, dialog);
      });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, dialog)) {
          dialog.close();
        }
      });
    }
  }

  // Fallback for declarative command="show-modal" when Invoker Commands aren't supported
  if (!('commandForElement' in HTMLButtonElement.prototype)) {
    for (const btn of document.querySelectorAll<HTMLButtonElement>('button[command="show-modal"][commandfor]')) {
      btn.addEventListener('click', () => {
        const targetId = btn.getAttribute('commandfor');
        if (!targetId) return;
        const dlg = document.getElementById(targetId);
        if (dlg instanceof HTMLDialogElement && !dlg.open) {
          dlg.showModal();
        }
      });
    }
  }

  // Reset returnValue on close so stale dialog return values never leak
  for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog')) {
    dialog.addEventListener('close', () => {
      dialog.returnValue = '';
    });
  }
}
