// Chrome DevTools Protocol: the connection every other part uses to talk to the browser.
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Small CDP client: one WebSocket, one session per tab. */
export class Cdp {
  #ws;
  #n = 0;
  #wait = new Map();
  #subs = new Set();
  #end = new Set();
  closed = false;
  static async connect(url) {
    const c = new Cdp();
    const ws = (c.#ws = new WebSocket(url));
    await new Promise((r, j) => {
      const no = () => {
        clearTimeout(late);
        ws.onopen = () => ws.close(); // it could still open later, without anyone knowing
        ws.close();
        j(new Error("No connection to the browser"));
      };
      const late = setTimeout(no, 5000);
      ws.onopen = () => {
        clearTimeout(late);
        r();
      };
      ws.onerror = no;
    });
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id) {
        const w = c.#wait.get(d.id);
        c.#wait.delete(d.id);
        if (w) d.error ? w.j(new Error(d.error.message)) : w.r(d.result);
      } else for (const f of c.#subs) f(d);
    };
    ws.onclose = (e) => {
      c.closed = true;
      const why = new Error(e.reason || "The browser was closed");
      for (const w of c.#wait.values()) w.j(why);
      c.#wait.clear();
      for (const f of c.#end) f();
    };
    return c;
  }
  send(method, params = {}, sessionId, ms = 15000) {
    return new Promise((r, j) => {
      if (this.closed) return j(new Error("The browser was closed or the agent is paused"));
      const id = ++this.#n;
      const t = setTimeout(() => {
        this.#wait.delete(id);
        j(new Error(`${method}: no answer within ${ms / 1000} s`));
      }, ms);
      this.#wait.set(id, {
        r: (v) => {
          clearTimeout(t);
          r(v);
        },
        j: (e) => {
          clearTimeout(t);
          j(e);
        },
      });
      this.#ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  on(f) {
    this.#subs.add(f);
    return () => this.#subs.delete(f);
  }
  onclose(f) {
    this.closed ? f() : this.#end.add(f);
  }
  close() {
    this.closed = true;
    this.#ws.close();
  }
}
