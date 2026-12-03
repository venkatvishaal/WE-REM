// Ambient Chrome Extension MV3 declarations (keeps extension typechecking cleanly offline/without @types/chrome)
declare namespace chrome {
  namespace runtime {
    const id: string | undefined;
    const lastError: { message?: string } | undefined;

    interface MessageSender {
      tab?: chrome.tabs.Tab;
      url?: string;
    }

    function sendMessage(message: any, callback?: (response: any) => void): Promise<any>;

    function getPlatformInfo(): Promise<any>;
    const onStartup: { addListener(callback: () => void): void };
    const onInstalled: { addListener(callback: (details: { reason: string }) => void): void };

    const onMessage: {
      addListener(
        callback: (
          message: any,
          sender: MessageSender,
          sendResponse: (response?: any) => void,
        ) => boolean | void,
      ): void;
    };
  }

  namespace tabs {
    interface Tab {
      id?: number;
      url?: string;
      title?: string;
      status?: string;
      windowId?: number;
    }

    function query(queryInfo: { active?: boolean; currentWindow?: boolean }): Promise<Tab[]>;
    function create(createProperties: { url: string; windowId?: number; active?: boolean }): Promise<Tab>;
    function remove(tabId: number): Promise<void>;
    function update(tabId: number, updateProperties: { url?: string; active?: boolean }): Promise<Tab>;
    const onUpdated: {
      addListener(callback: (tabId: number, changeInfo: { status?: string; url?: string }, tab: Tab) => void): void;
    };
    function sendMessage(tabId: number, message: any): Promise<any>;
    function sendMessage(tabId: number, message: any, callback: (response: any) => void): void;

    const onRemoved: {
      addListener(callback: (tabId: number) => void): void;
    };
  }

  namespace storage {
    interface StorageArea {
      get(keys?: string | string[] | Record<string, any> | null): Promise<Record<string, any>>;
      set(items: Record<string, any>): Promise<void>;
    }
    const local: StorageArea;
  }

  namespace action {
    function setBadgeText(details: { text: string; tabId?: number }): Promise<void>;
    function setBadgeBackgroundColor(details: { color: string; tabId?: number }): Promise<void>;
    function setTitle(details: { title: string; tabId?: number }): Promise<void>;
  }

  namespace scripting {
    function executeScript(injection: { target: { tabId: number }; files?: string[] }): Promise<any[]>;
    function executeScript<T>(injection: { target: { tabId: number }; world?: 'ISOLATED' | 'MAIN'; func: () => T | Promise<T> }): Promise<Array<{ result?: T }>>;
    interface RegisteredContentScript {
      id: string; js?: string[]; matches?: string[]; runAt?: 'document_start' | 'document_end' | 'document_idle';
      world?: 'ISOLATED' | 'MAIN'; allFrames?: boolean; persistAcrossSessions?: boolean;
    }
    function registerContentScripts(scripts: RegisteredContentScript[]): Promise<void>;
    function unregisterContentScripts(filter?: { ids?: string[] }): Promise<void>;
  }

  namespace alarms {
    interface Alarm { name: string; scheduledTime: number }
    function create(name: string, info: { when?: number; delayInMinutes?: number }): Promise<void>;
    function get(name: string): Promise<Alarm | undefined>;
    function clear(name: string): Promise<boolean>;
    const onAlarm: { addListener(callback: (alarm: Alarm) => void): void };
  }

  namespace windows {
    interface Window { id?: number; tabs?: chrome.tabs.Tab[] }
    function create(createData: { url?: string; focused?: boolean; state?: 'minimized' | 'normal'; type?: 'normal' | 'popup' }): Promise<Window>;
    function remove(windowId: number): Promise<void>;
  }

  namespace permissions {
    interface Permissions { origins?: string[]; permissions?: string[] }
    function contains(permissions: Permissions): Promise<boolean>;
    function request(permissions: Permissions): Promise<boolean>;
    function getAll(): Promise<Permissions>;
    const onAdded: { addListener(callback: (permissions: Permissions) => void): void };
    const onRemoved: { addListener(callback: (permissions: Permissions) => void): void };
  }

  namespace cookies {
    interface Cookie { name: string; domain: string }
    function getAll(details: { url?: string; domain?: string }): Promise<Cookie[]>;
  }

  namespace notifications {
    function create(notificationId: string, options: { type: 'basic'; iconUrl: string; title: string; message: string }): Promise<string>;
  }
}
