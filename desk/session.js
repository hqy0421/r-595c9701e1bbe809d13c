import { DispatchReceiver } from '../intake/receiver.js';
import { DeliveryTrace } from '../observe/trace.js';
import { ResourceCapture } from '../observe/resource.js';
import { ExposureWatch } from '../observe/exposure.js';
import { DwellTracker } from '../observe/dwell.js';
import { DispatchBook } from '../reading/book.js';

export class DeskSession {
  constructor(client, reservation, windowView, changed) {
    this.client = client;
    this.run = reservation.run;
    this.edition = reservation.edition;
    this.window = windowView;
    this.changed = changed;
    this.book = new DispatchBook(this.run, this.edition);
    this.trace = new DeliveryTrace(this.run);
    this.detached = false;
    this.receiver = new DispatchReceiver({
      client,
      run: this.run,
      edition: this.edition,
      trace: this.trace,
      onArticle: frame => this.article(frame),
      onHeaders: () => this.headers(),
      document,
    });
    this.exposure = new ExposureWatch(null, (id, sample) => this.expose(id, sample));
    // Continuous-preview gate. Its slots are keyed by column id and bound to
    // the exact delivered draft, so a new dispatch (new session/book) or a
    // replaced manuscript starts with no credit.
    this.dwell = new DwellTracker();
    this.dwellTimers = new Map();
    this.overlayOpen = false;
    this.resource = new ResourceCapture(
      client.endpoint(this.run.stream).href,
      this.trace.origin,
    );
  }

  mount() {
    this.window.reset(this.edition);
  }

  headers() {
    if (!this.detached) {
      this.book.start();
      this.changed();
    }
  }

  article(frame) {
    if (this.detached) {
      return;
    }
    this.book.arrive(frame, this.trace.elapsed());
    const element = this.window.append(frame);
    if (frame.kind === 'column') {
      const column = this.book.column(frame.column);
      this.exposure.attach(frame.column, element);
      this.dwell.bind(frame.column, column.draft);
    }
    this.changed();
  }

  expose(id, sample) {
    if (this.detached) {
      return;
    }
    const { visible, ...geometry } = sample;
    const at = this.trace.elapsed();
    if (this.book.expose(id, visible, at)) {
      this.trace.exposure(id, visible, geometry);
      this.changed();
    }
    this.syncDwell(id, at);
  }

  // A reader surface (pocket digest or the full reader dialog) covers the
  // reading window. While it is open every running preview spell is paused
  // and its partial time discarded; closing it starts fresh spells for the
  // columns the IntersectionObserver still reports as visible.
  setOverlay(open) {
    if (this.detached) {
      return;
    }
    this.overlayOpen = Boolean(open);
    const at = this.trace.elapsed();
    for (const column of this.book.columns.values()) {
      this.syncDwell(column.id, at);
    }
  }

  syncDwell(id, at) {
    const column = this.book.column(id);
    if (!column.receipt) {
      return;
    }
    const presented = column.visible && !this.overlayOpen;
    const transition = this.dwell.present(id, presented, at);
    if (this.dwell.qualified(id)) {
      this.clearDwellTimer(id);
      this.markReady(id, at);
      return;
    }
    if (transition.interrupted) {
      this.clearDwellTimer(id);
    } else if (transition.started) {
      this.armDwellTimer(id);
    }
  }

  armDwellTimer(id) {
    this.clearDwellTimer(id);
    const timer = setTimeout(() => {
      this.dwellTimers.delete(id);
      if (this.detached) {
        return;
      }
      const at = this.trace.elapsed();
      const ready = this.dwell.advance(at);
      for (const readyId of ready) {
        this.markReady(readyId, at);
      }
    }, this.dwell.duration);
    this.dwellTimers.set(id, timer);
  }

  clearDwellTimer(id) {
    const timer = this.dwellTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.dwellTimers.delete(id);
    }
  }

  markReady(id, at) {
    if (!this.book.qualifyColumn(id, at)) {
      return;
    }
    this.trace.dwell(id, this.dwell.duration);
    this.changed();
  }

  stop() {
    this.receiver.cancel();
  }

  detach() {
    this.detached = true;
    for (const id of [...this.dwellTimers.keys()]) {
      this.clearDwellTimer(id);
    }
    this.dwellTimers.clear();
    this.dwell.clear();
    this.exposure.close();
    this.stop();
  }

  async receive() {
    const outcome = await this.receiver.start();
    this.book.finish(outcome);
    this.changed();
    const [resource, journal] = await Promise.allSettled([
      this.resource.finish(),
      this.client.journal(this.run),
    ]);
    this.trace.closeMeasurements(resource, journal);
    this.changed();
  }
}
