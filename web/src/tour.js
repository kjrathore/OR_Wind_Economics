// Step-by-step walkthrough: dims the page, outlines one element and explains it in a small card.
// No dependencies. A step without `target` is shown as a centred card.

export class Tour {
  constructor(steps, { onEnd } = {}) {
    this.steps = steps;
    this.onEnd = onEnd;
    this.i = 0;
    this.prevFocus = null;
  }

  start() {
    this.prevFocus = document.activeElement;
    this.root = document.createElement("div");
    this.root.className = "tour";
    this.root.innerHTML =
      `<div class="tour-spot"></div>` +
      `<div class="tour-card" role="dialog" aria-modal="true" aria-labelledby="tour-title" tabindex="-1">` +
      `<div class="tour-count"></div><h2 id="tour-title"></h2><p class="tour-body"></p>` +
      `<div class="tour-nav"><button class="btn tour-skip">Skip</button><span></span>` +
      `<button class="btn tour-back">Back</button><button class="btn primary tour-next">Next</button></div></div>`;
    document.body.append(this.root);
    this.spot = this.root.querySelector(".tour-spot");
    this.card = this.root.querySelector(".tour-card");
    this.root.querySelector(".tour-skip").onclick = () => this.end();
    this.root.querySelector(".tour-back").onclick = () => this.go(this.i - 1);
    this.root.querySelector(".tour-next").onclick = () => (this.i === this.steps.length - 1 ? this.end() : this.go(this.i + 1));
    this.onKey = (e) => {
      if (e.key === "Escape") this.end();
      else if (e.key === "ArrowRight") this.root.querySelector(".tour-next").click();
      else if (e.key === "ArrowLeft" && this.i > 0) this.go(this.i - 1);
    };
    this.onResize = () => this.place();
    addEventListener("keydown", this.onKey);
    addEventListener("resize", this.onResize);
    this.go(0);
  }

  go(i) {
    this.i = i;
    const s = this.steps[i];
    s.before?.();
    this.card.querySelector(".tour-count").textContent = `${i + 1} of ${this.steps.length}`;
    this.card.querySelector("#tour-title").textContent = s.title;
    this.card.querySelector(".tour-body").textContent = s.body;
    this.card.querySelector(".tour-back").hidden = i === 0;
    this.card.querySelector(".tour-skip").hidden = i === this.steps.length - 1;
    this.card.querySelector(".tour-next").textContent = i === this.steps.length - 1 ? "Start exploring" : "Next";
    const el = s.target && document.querySelector(s.target);
    el?.scrollIntoView({ block: "nearest" });
    this.place();
    this.card.focus();
  }

  place() {
    const s = this.steps[this.i];
    const el = s.target && document.querySelector(s.target);
    const card = this.card;
    if (!el || !el.offsetParent) {
      this.spot.className = "tour-spot center";
      Object.assign(this.spot.style, { left: "50%", top: "50%", width: "0px", height: "0px" });
      Object.assign(card.style, { left: "50%", top: "50%", transform: "translate(-50%, -50%)" });
      return;
    }
    const pad = 6, r = el.getBoundingClientRect();
    this.spot.className = "tour-spot";
    Object.assign(this.spot.style, {
      left: `${r.left - pad}px`, top: `${r.top - pad}px`,
      width: `${r.width + pad * 2}px`, height: `${r.height + pad * 2}px`,
    });
    // Put the card beside the target if there is room, else below or above it.
    card.style.transform = "";
    const cw = Math.min(320, innerWidth - 32), ch = card.offsetHeight, gap = 14;
    let left, top;
    if (r.right + gap + cw < innerWidth - 16) { left = r.right + gap; top = r.top; }
    else if (r.left - gap - cw > 16) { left = r.left - gap - cw; top = r.top; }
    else if (r.bottom + gap + ch < innerHeight - 16) { left = r.left; top = r.bottom + gap; }
    else { left = r.left; top = r.top - gap - ch; }
    left = Math.max(16, Math.min(left, innerWidth - cw - 16));
    top = Math.max(16, Math.min(top, innerHeight - ch - 16));
    Object.assign(card.style, { left: `${left}px`, top: `${top}px` });
  }

  end() {
    removeEventListener("keydown", this.onKey);
    removeEventListener("resize", this.onResize);
    this.root.remove();
    this.prevFocus?.focus?.();
    this.onEnd?.();
  }
}
