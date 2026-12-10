"""Helpers for live browser tests. Each "device" is its own browser context
(own IndexedDB), driving the real frontend against the real bridge and server."""
import os
import time
from playwright.sync_api import sync_playwright, Page, BrowserContext

APP = os.environ.get('CHATDESK_APP', 'https://127.0.0.1:5173/')
BRIDGE = os.environ.get('CHATDESK_BRIDGE', 'wss://127.0.0.1:8081')
CHROME = os.environ.get('CHROME', '/home/ubuntu/.local/bin/google-chrome')
PASSWORD = 'correct horse battery'


def launch(p, media=False):
    args = ['--ignore-certificate-errors']
    if media:
        args += ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
    return p.chromium.launch(executable_path=CHROME, headless=True, args=args)


class Device:
    def __init__(self, browser, name, label=None):
        self.name = name
        self.label = label or name
        self.context: BrowserContext = browser.new_context(ignore_https_errors=True, permissions=['camera', 'microphone'])
        self.page: Page = self.context.new_page()
        self.console = []
        self.page.on('console', lambda m: self.console.append(m.text))
        self.page.on('pageerror', lambda e: self.console.append(f'PAGEERROR {e}'))

    def open(self, mode):
        self.page.goto(APP)
        self.page.fill('#bridge-url', BRIDGE)
        if mode == 'register':
            self.page.get_by_text('Create a new account', exact=False).first.click()
        self.page.fill('#login-username', self.name)
        self.page.fill('#login-password', PASSWORD)
        self.page.click('#connect-btn')
        wait(lambda: self.security() is not None, f'{self.label}: encryption session', 20)
        return self

    def js(self, expr, arg=None):
        return self.page.evaluate(expr, arg)

    def security(self):
        return self.js('() => window.__chatSocketAPI?.security ?? null')

    def messages(self):
        return self.js('''() => (window.__chatSocketAPI?.messages ?? []).map(m => ({kind: m.kind, sender: m.sender, body: m.body,
            own: !!m.own, status: m.status, room: m.room, target: m.target, attachment: m.attachment ?? null}))''')

    def bodies(self, kind=None):
        return [m['body'] for m in self.messages() if kind is None or m['kind'] == kind]

    def send_dm(self, to, text):
        self.js('([to, text]) => window.__chatSocketAPI.sendPrivate(to, text)', [to, text])

    def send_room(self, room, text):
        self.js('([room, text]) => window.__chatSocketAPI.sendRoomMessage(room, text)', [room, text])

    def nav(self, view):
        self.page.click(f'#nav-{view}')

    def confirm_verification(self, expect_code=None):
        self.page.wait_for_selector('#verify-confirm:not([disabled])', timeout=15000)
        code = self.page.locator('.verify-dialog .safety-code').inner_text()
        if expect_code is not None:
            assert code == expect_code, f'{self.label}: safety code {code} != {expect_code}'
        self.page.click('#verify-confirm')
        # The dialog closes, or moves straight on to the next account waiting to be verified.
        wait(lambda: self.page.locator('.verify-dialog .safety-code').count() == 0
             or self.page.locator('.verify-dialog .safety-code').inner_text() != code, f'{self.label}: verification accepted', 15)
        return code

    def has(self, text, kind=None):
        return any(text == b or text in b for b in self.bodies(kind))

    def wait_for(self, text, kind=None, timeout=20):
        wait(lambda: self.has(text, kind), f'{self.label}: message "{text}"', timeout, lambda: self.bodies()[-6:])


def wait(cond, what, timeout=20, debug=None):
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return
        time.sleep(0.2)
    raise AssertionError(f'timed out waiting for {what}' + (f' | {debug()}' if debug else ''))


def ok(message):
    print(f'  PASS  {message}', flush=True)
