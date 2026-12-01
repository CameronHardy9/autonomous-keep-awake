// An in-memory stand-in for the parts of the chrome.* API the extension uses.
// Tests swap the message handlers to play the other side of each conversation:
//   onRuntimeMessage(message)        answers chrome.runtime.sendMessage (content.js, popup.js -> worker)
//   onTabMessage(tabId, message)     answers chrome.tabs.sendMessage (worker, popup.js -> content.js)

function createEvent() {
  const listeners = []
  return {
    listeners,
    addListener: (fn) => listeners.push(fn),
    removeListener: (fn) => listeners.splice(listeners.indexOf(fn), 1),
    hasListener: (fn) => listeners.includes(fn),
    emit: (...args) => Promise.all(listeners.map((fn) => fn(...args))),
  }
}

function createStorageArea(name, onChanged) {
  const data = {}
  return {
    data,
    async get(keys) {
      if (keys == null) return structuredClone(data)
      const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys)
      const result = {}
      for (const key of list) if (key in data) result[key] = structuredClone(data[key])
      return result
    },
    async set(items) {
      const changes = {}
      for (const [key, value] of Object.entries(items)) {
        changes[key] = { oldValue: data[key], newValue: value }
        data[key] = structuredClone(value)
      }
      await onChanged.emit(changes, name)
    },
    async remove(keys) {
      for (const key of [].concat(keys)) delete data[key]
    },
  }
}

export function createChrome({ now = () => Date.now() } = {}) {
  const storageChanged = createEvent()
  const alarms = new Map()
  const badges = new Map()
  const badge = (tabId) => {
    if (!badges.has(tabId)) badges.set(tabId, { text: '', background: null, color: null })
    return badges.get(tabId)
  }

  const chrome = {
    onRuntimeMessage: async () => undefined,
    onTabMessage: async () => {
      throw new Error('Could not establish connection. Receiving end does not exist.')
    },
    sentRuntimeMessages: [],
    sentTabMessages: [],
    activeTabId: 1,
    badges,
    alarmsByName: alarms,

    runtime: {
      onMessage: createEvent(),
      async sendMessage(message) {
        chrome.sentRuntimeMessages.push(message)
        return chrome.onRuntimeMessage(message)
      },
    },
    tabs: {
      onRemoved: createEvent(),
      async query() {
        return [{ id: chrome.activeTabId }]
      },
      async sendMessage(tabId, message) {
        chrome.sentTabMessages.push({ tabId, message })
        return chrome.onTabMessage(tabId, message)
      },
    },
    storage: {
      onChanged: storageChanged,
      local: createStorageArea('local', storageChanged),
      session: createStorageArea('session', storageChanged),
    },
    alarms: {
      onAlarm: createEvent(),
      async create(name, info) {
        const scheduledTime = info.when ?? now() + (info.delayInMinutes ?? info.periodInMinutes) * 60_000
        alarms.set(name, { name, scheduledTime, periodInMinutes: info.periodInMinutes })
      },
      async get(name) {
        return alarms.get(name)
      },
      async clear(name) {
        return alarms.delete(name)
      },
      fire(name) {
        return chrome.alarms.onAlarm.emit({ name, scheduledTime: alarms.get(name)?.scheduledTime })
      },
    },
    action: {
      async setBadgeText({ tabId, text }) {
        badge(tabId).text = text
      },
      async setBadgeBackgroundColor({ tabId, color }) {
        badge(tabId).background = color
      },
      async setBadgeTextColor({ tabId, color }) {
        badge(tabId).color = color
      },
    },
  }

  // Delivers a message to this side's chrome.runtime.onMessage listeners the way Chrome
  // does: resolves with the response, or undefined when no listener responds.
  chrome.deliver = (message, sender = {}) =>
    new Promise((resolve) => {
      let async = false
      let answered = false
      const sendResponse = (response) => {
        answered = true
        resolve(response)
      }
      for (const listener of chrome.runtime.onMessage.listeners) {
        if (listener(message, sender, sendResponse) === true) async = true
      }
      if (!async && !answered) resolve(undefined)
    })

  return chrome
}

// Lets promise callbacks, MutationObserver callbacks and message round trips settle.
export async function flush(times = 3) {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}
