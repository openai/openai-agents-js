import { pathToFileURL } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import {
  type Computer,
  getDefaultOpenAIClient,
  ModelTimeoutError,
  OpenAIResponsesModel,
} from '@openai/agents';
import OpenAI from 'openai';

const HEADLESS = process.env.COMPUTER_USE_HEADLESS !== '0';
// If you change the task or page, update WEATHER_PROMPT and checkForecastTarget together.
const START_URL = process.env.COMPUTER_USE_START_URL;
const DEMO_PAGE_HTML = `<!doctype html>
<html>
  <head>
    <title>Tokyo Weather Demo</title>
    <style>
      body {
        font-family: system-ui, sans-serif;
        margin: 40px;
      }
      section {
        max-width: 520px;
      }
      button {
        font: inherit;
        padding: 8px 12px;
      }
    </style>
    <script>
      function refreshForecast() {
        document.querySelector('[data-testid="status"]').textContent =
          'Forecast refreshed at demo time.';
        document.querySelector('[data-testid="current"]').textContent =
          'Current conditions: partly cloudy, 22C.';
        document.querySelector('[data-testid="details"]').textContent =
          'Wind: 37 km/h. Visibility: 10 km. Precipitation: 0.1 mm.';
        document.querySelector('[data-testid="outlook"]').hidden = false;
      }
    </script>
  </head>
  <body>
    <section>
      <h1>Tokyo Weather Demo</h1>
      <p data-testid="status">Forecast pending.</p>
      <button type="button" onclick="refreshForecast()">Refresh forecast</button>
      <p data-testid="current">Current conditions: not loaded.</p>
      <p data-testid="details">Details: not loaded.</p>
      <div data-testid="outlook" hidden>
        <h2>Today</h2>
        <ul>
          <li>Morning: partly cloudy, 19C.</li>
          <li>Noon: sunny, 20C.</li>
          <li>Evening: partly cloudy, 20C.</li>
          <li>Night: clear, 19C.</li>
        </ul>
      </div>
    </section>
  </body>
</html>`;
export const AGENT_INSTRUCTIONS =
  'You are a helpful agent. Use the browser computer tool to inspect web pages.';
export const WEATHER_PROMPT =
  'Use the browser computer tool to click the Refresh forecast button, then summarize the Tokyo weather shown on the page.';

export function isComputerUseCli(moduleUrl: string): boolean {
  return !!process.argv[1] && moduleUrl === pathToFileURL(process.argv[1]).href;
}

export function weatherModelOptions(isCli: boolean) {
  // An explicit Responses model bypasses the caller's model provider.
  const configured = getDefaultOpenAIClient();
  if (!configured && !isCli) {
    throw new Error(
      'Call setDefaultOpenAIClient() with the intended screenshot destination before running an imported computer use example.',
    );
  }
  // A client or runner retry could resend a screenshot after the page changes.
  const client =
    configured?.withOptions({ maxRetries: 0 }) ?? new OpenAI({ maxRetries: 0 });
  return {
    model: new OpenAIResponsesModel(client, 'gpt-6.1-terra'),
    modelSettings: {
      toolChoice: 'required',
      timeoutMs: 30_000,
      retry: { maxRetries: 0 },
    },
  };
}

export function handleComputerUseError(error: unknown): never {
  // Model timeouts carry the run state, which can include screenshots.
  console.error(error instanceof ModelTimeoutError ? error.message : error);
  process.exit(1);
}

const CUA_KEY_TO_PLAYWRIGHT_KEY: Record<string, string> = {
  '/': 'Divide',
  '\\': 'Backslash',
  alt: 'Alt',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
  arrowup: 'ArrowUp',
  backspace: 'Backspace',
  capslock: 'CapsLock',
  cmd: 'Meta',
  ctrl: 'Control',
  delete: 'Delete',
  end: 'End',
  enter: 'Enter',
  esc: 'Escape',
  home: 'Home',
  insert: 'Insert',
  option: 'Alt',
  pagedown: 'PageDown',
  pageup: 'PageUp',
  shift: 'Shift',
  space: ' ',
  super: 'Meta',
  tab: 'Tab',
  win: 'Meta',
};

// --- LocalPlaywrightComputer Implementation ---

export class LocalPlaywrightComputer implements Computer {
  private _browser: Browser | null = null;
  private _page: Page | null = null;

  get dimensions(): [number, number] {
    return [1024, 768];
  }

  get environment(): 'browser' {
    return 'browser';
  }

  get browser(): Browser {
    if (!this._browser) throw new Error('Browser not initialized');
    return this._browser;
  }

  get page(): Page {
    if (!this._page) throw new Error('Page not initialized');
    return this._page;
  }

  async _get_browser_and_page(): Promise<[Browser, Page]> {
    const [width, height] = this.dimensions;
    const browser = await chromium.launch({
      headless: HEADLESS,
      args: [`--window-size=${width},${height}`],
    });
    try {
      const page = await browser.newPage();
      await page.setViewportSize({ width, height });
      if (START_URL) {
        await page.goto(START_URL, { waitUntil: 'domcontentloaded' });
      } else {
        await page.setContent(DEMO_PAGE_HTML, {
          waitUntil: 'domcontentloaded',
        });
      }
      return [browser, page];
    } catch (error) {
      await browser.close().catch(() => {});
      throw error;
    }
  }

  async init(): Promise<this> {
    [this._browser, this._page] = await this._get_browser_and_page();
    return this;
  }

  async dispose(): Promise<void> {
    console.log('Disposing of browser and page');
    if (this._browser) await this._browser.close();
    this._browser = null;
    this._page = null;
  }

  async screenshot(): Promise<string> {
    console.log('Taking a screenshot');
    try {
      if (!this._page) throw new Error('Page not initialized');
      if (!this._browser) throw new Error('Browser not initialized');
      if (typeof this._page.isClosed === 'function' && this._page.isClosed()) {
        throw new Error('Page is already closed');
      }
      // Be more lenient: fall back to 'load' if networkidle stalls (e.g., long polling ads/widgets).
      try {
        await this._page.waitForLoadState('networkidle', { timeout: 15000 });
      } catch (_err) {
        console.warn('networkidle wait timed out; retrying with load state');
        await this._page.waitForLoadState('load', { timeout: 15000 });
      }
      const buf = await this._page.screenshot({ fullPage: false });
      return Buffer.from(buf).toString('base64');
    } catch (err) {
      console.error('Screenshot failed:', err);
      throw err;
    }
  }

  private async checkForecastTarget(x: number, y: number): Promise<void> {
    // The page can change while the model decides or a person reviews the action.
    const target = this.page.getByRole('button', {
      name: 'Refresh forecast',
      exact: true,
    });
    const matches = await target.evaluateAll(
      (buttons, point) =>
        buttons.length === 1 &&
        buttons[0].contains(document.elementFromPoint(point.x, point.y)),
      { x, y },
    );
    if (!matches) {
      throw new Error('The click does not target the Refresh forecast button.');
    }
  }

  async click(
    x: number,
    y: number,
    button: 'left' | 'right' | 'wheel' | 'back' | 'forward' = 'left',
  ): Promise<void> {
    if (button === 'back' || button === 'forward') {
      throw new Error(`Unsupported Playwright mouse button: ${button}`);
    }
    await this.checkForecastTarget(x, y);
    console.log(`Clicking at (${x}, ${y})`);
    await this.page.mouse.click(x, y, {
      button: button === 'wheel' ? 'middle' : button,
    });
  }

  async doubleClick(x: number, y: number): Promise<void> {
    await this.checkForecastTarget(x, y);
    console.log('doubleClick');
    await this.page.mouse.dblclick(x, y);
  }

  async scroll(
    x: number,
    y: number,
    scrollX: number,
    scrollY: number,
  ): Promise<void> {
    console.log(`Scrolling to (${x}, ${y}) by (${scrollX}, ${scrollY})`);
    await this.page.mouse.move(x, y);
    await this.page.evaluate(
      ([sx, sy]) => window.scrollBy(sx, sy),
      [scrollX, scrollY],
    );
  }

  async type(text: string): Promise<void> {
    console.log(`Typing: ${text}`);
    await this.page.keyboard.type(text);
  }

  async wait(): Promise<void> {
    console.log('Waiting');
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  async move(x: number, y: number): Promise<void> {
    console.log(`Moving to (${x}, ${y})`);
    await this.page.mouse.move(x, y);
  }

  async keypress(keys: string[]): Promise<void> {
    console.log(`Pressing keys: ${keys}`);
    const mappedKeys = keys.map(
      (key) => CUA_KEY_TO_PLAYWRIGHT_KEY[key.toLowerCase()] || key,
    );
    for (const key of mappedKeys) {
      await this.page.keyboard.down(key);
    }
    for (const key of mappedKeys.reverse()) {
      await this.page.keyboard.up(key);
    }
  }

  async drag(path: Array<[number, number]>): Promise<void> {
    console.log(`Dragging path: ${path}`);
    if (!path.length) return;
    await this.page.mouse.move(path[0][0], path[0][1]);
    await this.page.mouse.down();
    for (const [px, py] of path.slice(1)) {
      await this.page.mouse.move(px, py);
    }
    await this.page.mouse.up();
  }
}
