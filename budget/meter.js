function limitValue(value, name, max) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new RangeError('Out of range: ' + name);
  }
  return value;
}

export class ByteMeter {
  #limit;
  #lanes;
  #windowMs;
  #now;
  #open = new Map();
  #charges = [];
  #totals = new Map();
  #settled = 0;
  #next = 0;

  constructor(limit = 32768, lanes = 2, { now = () => performance.now(), windowMs = 30000 } = {}) {
    if (typeof now !== 'function') {
      throw new TypeError('Meter clock must be a function');
    }
    limitValue(windowMs, 'quota window', 3600000);
    this.#now = now;
    this.#windowMs = windowMs;
    this.configure(limit, lanes);
  }

  configure(limit, lanes) {
    const bytes = limitValue(limit, 'page allowance', 16777216);
    const count = limitValue(lanes, 'parallel departures', 12);
    this.#limit = bytes;
    this.#lanes = count;
  }

  #prune() {
    const cutoff = this.#now() - this.#windowMs;
    while (this.#charges.length && this.#charges[0].at <= cutoff) {
      this.#charges.shift();
    }
  }

  #spent() {
    this.#prune();
    let bytes = 0;
    for (const charge of this.#charges) {
      bytes += charge.bytes;
    }
    return bytes;
  }

  #reserveFor(row) {
    // 已读正文按段落在窗口内计费；未读部分仍保留整段估算。
    return Math.max(row.estimate - row.read, 0) + this.#readHeld(row);
  }

  #readHeld(row) {
    const cutoff = this.#now() - this.#windowMs;
    let held = 0;
    for (const segment of row.segments) {
      if (segment.at > cutoff) {
        held += segment.bytes;
      }
    }
    return held;
  }

  snapshot() {
    this.#prune();
    let reserved = 0;
    for (const row of this.#open.values()) {
      reserved += this.#reserveFor(row);
    }
    const paid = this.#spent();
    const balance = this.#limit - reserved - paid;
    return {
      limit: this.#limit,
      lanes: this.#lanes,
      windowMs: this.#windowMs,
      paid,
      settled: this.#settled,
      reserved,
      held: reserved + paid,
      available: Math.max(0, balance),
      overage: Math.max(0, -balance),
      freeLanes: Math.max(0, this.#lanes - this.#open.size),
      active: this.#open.size,
      byKey: Object.fromEntries(this.#totals),
    };
  }

  quote(estimate) {
    limitValue(estimate, 'estimate', 1048576);
    const state = this.snapshot();
    if (!state.freeLanes) {
      return { allowed: false, reason: 'lanes' };
    }
    if (estimate > state.available) {
      return { allowed: false, reason: 'allowance' };
    }
    return { allowed: true, reason: null };
  }

  reserve(key, estimate) {
    const decision = this.quote(estimate);
    if (!decision.allowed) {
      return decision;
    }
    const ticket = ++this.#next;
    this.#open.set(ticket, {
      key,
      estimate,
      read: 0,
      segments: [],
    });
    return { ...decision, ticket };
  }

  progress(ticket, cumulative) {
    const row = this.#open.get(ticket);
    if (!row) {
      return false;
    }
    limitValue(cumulative, 'body bytes', 16777216);
    if (cumulative < row.read) {
      throw new RangeError('Body byte count moved backwards');
    }
    const delta = cumulative - row.read;
    if (delta > 0) {
      row.segments.push({ at: this.#now(), bytes: delta });
      row.read = cumulative;
    }
    return true;
  }

  #settle(row) {
    const cutoff = this.#now() - this.#windowMs;
    let charged = 0;
    let released = 0;
    for (const segment of row.segments) {
      if (segment.at <= cutoff) {
        // 该段正文已在窗口外，费用早已自动归还，不能再次入账。
        released += segment.bytes;
      } else {
        this.#charges.push({ ...segment, key: row.key });
        charged += segment.bytes;
      }
    }
    released += Math.max(0, row.estimate - row.read);
    const prior = this.#totals.get(row.key) ?? 0;
    this.#totals.set(row.key, prior + row.read);
    this.#settled += row.read;
    return { key: row.key, paid: charged, read: row.read, released };
  }

  finish(ticket) {
    const row = this.#open.get(ticket);
    if (!row) {
      return null;
    }
    this.#open.delete(ticket);
    return this.#settle(row);
  }
}
