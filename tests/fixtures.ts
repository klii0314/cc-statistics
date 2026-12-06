/** The props the band hook is drawn with, shared by the view and event tests. */
export const BAND = {
  plugin: 'cc-statistics',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 8,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 8 },
    view: {},
  },
} as const

// The sandbox the tests run in has the timer; its types do not.
declare function setTimeout(handler: () => void, timeout: number): unknown

/**
 * A turn of the event loop: the engine runs a timer's callback outside the
 * microtasks that settling a held clock flushes.
 */
export const macrotask = (): Promise<void> => new Promise(resolve => {
  setTimeout(resolve, 1)
})
