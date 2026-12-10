"""Live test: the conversation survives a full server + bridge restart, and tampered ciphertext is rejected."""
import subprocess
import time
from playwright.sync_api import sync_playwright
from common import Device, launch, ok, wait, BRIDGE, PASSWORD

RUN = str(int(time.time()))[-6:]
ALICE, BOB = f'alice{RUN}', f'bob{RUN}'


def relogin(d):
    d.page.reload()
    d.page.fill('#bridge-url', BRIDGE)
    d.page.fill('#login-username', d.name)
    d.page.fill('#login-password', PASSWORD)
    d.page.click('#connect-btn')
    wait(lambda: (d.security() or {}).get('status') == 'ready', f'{d.label} ready again', 30, lambda: d.bodies()[-4:])


with sync_playwright() as p:
    browser = launch(p)
    alice = Device(browser, ALICE).open('register')
    bob = Device(browser, BOB).open('register')
    alice.send_dm(BOB, 'before restart')
    code = alice.confirm_verification(); bob.confirm_verification(expect_code=code)
    bob.wait_for('before restart', 'private')

    subprocess.run(['setsid', 'bash', '/home/ubuntu/run/start.sh'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(12)
    relogin(alice); relogin(bob)
    alice.send_dm(BOB, 'after restart one')
    bob.wait_for('after restart one', 'private')
    bob.send_dm(ALICE, 'after restart two')
    alice.wait_for('after restart two', 'private')
    assert alice.page.locator('.verify-dialog').count() == 0 and bob.page.locator('.verify-dialog').count() == 0
    ok('server and bridge restart: both users sign back in and keep talking, no re-verification')

    # A relay that flips one byte, or replays an old ciphertext, gets nothing through.
    captured = bob.js('''() => new Promise(resolve => {
      const api = window.__chatSocketAPI;
      resolve(api.messages.filter(m => m.rawPayload && m.rawType === 'msg_direct').map(m => m.rawPayload).slice(-1)[0] ?? null);
    })''')
    assert captured, 'no captured ciphertext frame'
    import json
    frame = json.loads(captured)
    before = len(bob.messages())
    replay = dict(frame, msg_id='replayed-' + RUN)
    bob.js('(raw) => window.__chatInjectFrame(raw)', json.dumps(replay))
    body = frame['content']
    flipped = body[:-12] + ('A' if body[-12] != 'A' else 'B') + body[-11:]
    bob.js('(raw) => window.__chatInjectFrame(raw)', json.dumps(dict(frame, msg_id='tampered-' + RUN, content=flipped)))
    time.sleep(2)
    new = bob.messages()[before:]
    assert len(new) == 2 and all(m['kind'] == 'error' for m in new), new
    assert not any('after restart' in m['body'] for m in new)
    ok('a replayed ciphertext and a bit-flipped ciphertext are both rejected with an error, not displayed')
    bob.send_dm(ALICE, 'still fine after attack')
    alice.wait_for('still fine after attack', 'private')
    ok('the conversation keeps working after the rejected frames')
    browser.close()
print('RESTART LIVE TEST PASSED')
