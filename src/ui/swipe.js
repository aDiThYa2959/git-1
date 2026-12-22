'use strict';
// Reads two-finger trackpad movement and decides what it means. Kept apart from the sidebar so
// it can be tested against recorded and simulated swipes (test/swipe.js).
//
// The hard part: the browser isn't told when fingers touch or leave the trackpad. After you let
// go, macOS keeps sending "momentum" for up to a second or so, and a second swipe can start in
// the middle of it. What gives new fingers away is that momentum only ever slows down, never
// turns round, and never pauses. Speeds are worked out from the events' own timestamps, so a
// busy moment on the Mac (several events arriving at once) doesn't confuse it.
//
// feed() returns one of:
//   null                       not a sideways swipe: leave it to normal scrolling
//   { hold: true }             sideways, but nothing to do (leftover momentum)
//   { begin, move, x }         follow the fingers: x = distance so far (+ = towards the next space)
//   { begin, commit, dir, speed }   far or fast enough: change space (dir +1 next, -1 previous)
// end() is called when no event has come for a while: { commit, dir, speed }, { cancel } or null.
(function (root) {
  const GAP = 70; // ms without events: momentum was stopped, or has run out
  const WINDOW = 50; // ms over which speed is measured

  class SwipeTracker {
    constructor() { this.reset(); }

    reset() {
      this.axis = null; // null | 'x' | 'y'
      this.sx = 0; this.sy = 0; this.x = 0;
      this.done = false; // already changed space; the rest is momentum until new fingers arrive
      this.dir = 0;
      this.peak = 0; this.low = 0;
      this.trail = [];
      this.last = 0;
    }

    // Average speed over the last WINDOW ms, in px/ms, with its sign. An event that arrives late
    // carries all the movement since the one before it, so each is spread over that time.
    speed(t) {
      const from = t - WINDOW;
      let sum = 0;
      for (const p of this.trail) {
        if (p.t <= from) continue;
        sum += p.dx * (p.t - Math.max(from, p.from)) / Math.max(1, p.t - p.from);
      }
      return sum / WINDOW;
    }

    // width: how far one space is
    // can(dir): is there a space that way?
    feed(dx, dy, t, { width, can = () => true }) {
      const gap = this.last ? t - this.last : 0;
      if (this.last && (gap > 140 || (this.done && gap > GAP))) this.reset();
      const from = this.last && t - this.last < 60 ? Math.min(this.last, t - 1) : t - 10;
      this.last = t;
      this.trail.push({ t, from, dx, dy });
      while (this.trail.length && this.trail[0].t < t - 120) this.trail.shift();

      if (this.done) {
        const v = Math.abs(this.speed(t));
        const turned = Math.abs(dx) >= 2 && Math.sign(dx) !== this.dir;
        const faster = this.low < this.peak * 0.75 && v > this.low * 1.3 + 0.12;
        if (v >= this.peak) { this.peak = v; this.low = v; } // the same fingers, still speeding up
        else this.low = Math.min(this.low, v);
        if (!turned && !faster) return { hold: true };
        // New fingers. Count only what they've done, not the momentum before them.
        this.reset();
        this.last = t;
        this.trail = [{ t, from, dx, dy }];
      }

      let begin = false;
      if (this.axis === 'y') {
        // A swipe that started a little up or down still counts once it's clearly sideways.
        let ax = 0; let ay = 0;
        for (const p of this.trail) if (p.t > t - 80) { ax += Math.abs(p.dx); ay += Math.abs(p.dy); }
        if (!(ax > 14 && ax > ay * 1.8)) return null;
        this.axis = null; this.sx = ax; this.sy = ay;
      }
      if (!this.axis) {
        this.sx += Math.abs(dx); this.sy += Math.abs(dy);
        if (this.sx + this.sy < 4) return this.sx > this.sy ? { hold: true } : null;
        this.axis = this.sx >= this.sy * 0.85 ? 'x' : 'y';
        if (this.axis === 'y') return null;
        begin = true;
        this.x = 0;
      }

      this.x += dx;
      const dir = Math.sign(this.x);
      const v = this.speed(t);
      const far = Math.abs(this.x) >= width * 0.34;
      const quick = Math.abs(this.x) >= Math.min(44, width * 0.18) && v * dir >= 0.85;
      if (dir && can(dir) && Math.sign(dx || dir) === dir && (far || quick)) return { begin, ...this.commit(dir, v, width) };
      return { begin, move: true, x: this.x };
    }

    commit(dir, v, width) {
      this.done = true;
      this.dir = dir;
      this.peak = this.low = Math.abs(v);
      return { commit: true, dir, speed: Math.max(0, v * dir) * 1000 / width };
    }

    end({ width, can = () => true }) {
      const { axis, done, x, last } = this;
      const dir = Math.sign(x);
      // Let go part-way: go on if it was clearly heading there, otherwise go back.
      const v = this.speed(last);
      const go = axis === 'x' && !done && dir && can(dir) && Math.abs(x) >= width * 0.2 && v * dir > -0.05;
      this.reset();
      if (axis !== 'x' || done) return null;
      return go ? { commit: true, dir, speed: 0 } : { cancel: true };
    }
  }

  root.SwipeTracker = SwipeTracker;
  if (typeof module !== 'undefined') module.exports = { SwipeTracker };
})(typeof window === 'undefined' ? {} : window);
