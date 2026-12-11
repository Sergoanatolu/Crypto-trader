import type { BrowserContext } from '@playwright/test'
// Playwright's WebSocket routing does not cover dedicated-worker sockets.
// Replace only the test worker transport, keeping all production code intact.
export async function mockWorkerSockets(context: BrowserContext) {
  await context.addInitScript(() => {
    const NativeWorker = window.Worker
    window.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        const source = `globalThis.__testSockets=[];globalThis.WebSocket=class{constructor(url){this.url=url;this.readyState=1;globalThis.__testSockets.push(this);queueMicrotask(()=>this.onopen?.({}));}send(){}close(){this.readyState=3;this.onclose?.({});}};let queued=[];self.onmessage=e=>queued.push(e);await import(${JSON.stringify(String(url))});for(const e of queued)self.onmessage(e);`
        const blob = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
        super(blob, { ...options, type: 'module' }); setTimeout(() => URL.revokeObjectURL(blob), 30000)
      }
    }
  })
}
