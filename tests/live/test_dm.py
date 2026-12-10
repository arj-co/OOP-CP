"""Live test: direct messages, verification, second device, revocation, reload."""
import sqlite3
import subprocess
import sys
import time
from playwright.sync_api import sync_playwright
from common import Device, launch, ok, wait

DB = sys.argv[1] if len(sys.argv) > 1 else '/home/ubuntu/run/chat.db'
RUN = str(int(time.time()))[-6:]
ALICE, BOB = f'alice{RUN}', f'bob{RUN}'
SECRETS = []


def say(text):
    SECRETS.append(text)
    return text


with sync_playwright() as p:
    browser = launch(p)
    alice = Device(browser, ALICE, 'alice-laptop').open('register')
    bob = Device(browser, BOB, 'bob').open('register')
    assert alice.security()['status'] == 'ready' and bob.security()['status'] == 'ready'
    recovery_key = alice.security()['unsavedRecoveryKey']
    assert recovery_key and len(recovery_key.replace('-', '')) == 52
    ok('first sign-in creates a device, a signed device list, and a recovery key')

    # 1. Nothing is sent before the user verifies the recipient.
    alice.send_dm(BOB, say('hello bob, this is secret one'))
    code = alice.confirm_verification()
    bob.wait_for('sent an encrypted message. Verify', 'system')
    assert not bob.has('secret one'), 'bob must not see the text before verifying'
    ok('recipient sees only a "verify to read" notice before verification')
    bob.confirm_verification(expect_code=code)
    bob.wait_for('hello bob, this is secret one', 'private')
    ok(f'both screens showed the same safety code ({code}); message decrypted after verification')

    bob.send_dm(ALICE, say('hi alice, secret two'))
    alice.wait_for('hi alice, secret two', 'private')
    ok('reply decrypts without any further prompt')

    # 2. Reload keeps keys; the conversation continues.
    alice.page.reload()
    alice.page.fill('#login-username', ALICE)
    alice.page.fill('#login-password', 'correct horse battery')
    alice.page.fill('#bridge-url', 'wss://127.0.0.1:8081')
    alice.page.click('#connect-btn')
    wait(lambda: (alice.security() or {}).get('status') == 'ready', 'alice ready after reload', debug=lambda: [alice.security(), alice.bodies()[-4:], alice.console[-6:]])
    bob.send_dm(ALICE, say('after reload secret three'))
    alice.wait_for('after reload secret three', 'private')
    alice.send_dm(BOB, say('alice after reload secret four'))
    bob.wait_for('alice after reload secret four', 'private')
    ok('browser reload restores keys from IndexedDB; both directions still work')
    alice.js('() => window.__chatSocketAPI.securityActions.backupNow()')

    # 3. A second browser for alice is locked until the recovery key is entered.
    phone = Device(browser, ALICE, 'alice-phone').open('login')
    assert phone.security()['status'] == 'needs_link'
    phone.send_dm(BOB, 'must not be sent')
    wait(lambda: any('not linked' in b for b in phone.bodies()), 'phone refuses to send')
    ok('a new browser cannot send or read until linked')
    phone.nav('security')
    phone.page.fill('#recovery-key-input', recovery_key)
    phone.page.click('#link-device-btn')
    wait(lambda: phone.security()['status'] == 'ready', 'phone linked')
    assert len(phone.security()['devices']) == 2
    ok('recovery key links the second device')
    phone.js(f'''() => window.__chatSocketAPI.requestHistory('direct', {{ with: '{BOB}', limit: 50 }})''')
    wait(lambda: any('secret one' in e['content'] for e in phone.js('() => window.__chatSocketAPI.historyEntries')), 'restored history',
         debug=lambda: phone.js('() => window.__chatSocketAPI.historyEntries.map(e => e.content)'))
    ok('earlier messages are readable on the new device from the encrypted backup')

    wait(lambda: len(alice.security()['devices']) == 2, 'laptop learns about phone')
    bob.send_dm(ALICE, say('to both devices secret five'))
    alice.wait_for('to both devices secret five', 'private')
    phone.wait_for('to both devices secret five', 'private')
    ok('a message from bob reaches both of alice\'s devices (bob verified nothing new)')
    phone.send_dm(BOB, say('typed on phone secret six'))
    bob.wait_for('typed on phone secret six', 'private')
    alice.wait_for('typed on phone secret six', 'private')
    assert any(m['own'] and 'secret six' in m['body'] for m in alice.messages())
    ok('a message sent from the phone shows on bob and on alice\'s laptop as her own')

    # 4. Revoke the phone.
    alice.nav('security')
    phone_id = [d['id'] for d in alice.security()['devices'] if not d['current']][0]
    alice.page.click(f'[data-revoke="{phone_id}"]')
    alice.page.fill('#revoke-key-input', recovery_key)
    alice.page.click('#revoke-confirm')
    wait(lambda: len(alice.security()['devices']) == 1, 'device removed')
    wait(lambda: phone.security()['status'] == 'revoked', 'phone locks itself')
    time.sleep(1)
    bob.send_dm(ALICE, say('after revocation secret seven'))
    alice.wait_for('after revocation secret seven', 'private')
    time.sleep(2)
    assert not phone.has('secret seven'), 'revoked phone must not decrypt'
    ok('revoked device locks itself and cannot read later messages')

    # 5. The server only ever stored ciphertext.
    time.sleep(1)
    rows = sqlite3.connect(DB).execute(
        "SELECT content FROM messages WHERE sender IN (?, ?)", (ALICE, BOB)).fetchall()
    assert len(rows) >= 7, rows
    assert all(r[0].startswith('MLS1:') for r in rows), [r[0][:30] for r in rows]
    for secret in SECRETS:
        grep = subprocess.run(['grep', '-rl', secret, '/home/ubuntu/run'], capture_output=True, text=True)
        assert grep.stdout.strip() == '', f'plaintext "{secret}" found in {grep.stdout}'
    ok(f'{len(rows)} stored rows are all MLS ciphertext; no plaintext in DB, logs, directory, or backups')
    browser.close()
print('DM LIVE TEST PASSED')
