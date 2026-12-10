"""Live test: encrypted rooms (add, remove, rekey) and encrypted attachments."""
import glob
import os
import sqlite3
import subprocess
import time
from playwright.sync_api import sync_playwright
from common import Device, launch, ok, wait

RUN_DIR = '/home/ubuntu/run'
RUN = str(int(time.time()))[-6:]
ALICE, BOB, CAROL, MALLORY = f'alice{RUN}', f'bob{RUN}', f'carol{RUN}', f'mallory{RUN}'
ROOM = f'lab{RUN}'
SECRETS = []
FILE_MARK = b'TOP-SECRET-FILE-CONTENT-' + RUN.encode()
FILE_NAME = f'salary-report-{RUN}.txt'


def say(text):
    SECRETS.append(text)
    return text


def room_ready(device, text='ncrypt'):
    return any(ROOM in b and ('established' in b or 'verified MLS' in b) for b in device.bodies('system'))


def verify_all(devices, rounds=12):
    """Click through any pending verification dialogs on every device."""
    for _ in range(rounds):
        clicked = False
        for d in devices:
            if d.page.locator('#verify-confirm:not([disabled])').count():
                d.confirm_verification()
                clicked = True
        if not clicked:
            time.sleep(0.5)


UPLOAD = '''async ([room, name, text, size]) => {
  const bytes = new Uint8Array(size);
  const mark = new TextEncoder().encode(text);
  for (let i = 0; i < size; i += 4096) bytes.set(mark.slice(0, Math.min(mark.length, size - i)), i);
  const file = new File([bytes], name, { type: 'text/plain' });
  const meta = await window.__chatSocketAPI.uploadAttachment(file, { conversationType: 'room', roomName: room });
  window.__chatSocketAPI.sendRoomMessage(room, 'see attached', meta);
  return meta;
}'''
DOWNLOAD = '''async (id) => {
  const url = await window.__chatSocketAPI.fetchAttachmentUrl(id, true);
  const buf = new Uint8Array(await (await fetch(url)).arrayBuffer());
  return { size: buf.length, head: new TextDecoder().decode(buf.slice(0, 64)) };
}'''

with sync_playwright() as p:
    browser = launch(p)
    alice = Device(browser, ALICE).open('register')
    bob = Device(browser, BOB).open('register')
    carol = Device(browser, CAROL).open('register')
    everyone = [alice, bob, carol]

    alice.js('(r) => window.__chatSocketAPI.createRoom(r)', ROOM)
    wait(lambda: ROOM in alice.js('() => window.__chatSocketAPI.joinedRooms'), 'alice created room')
    time.sleep(0.5)
    bob.js('(r) => window.__chatSocketAPI.joinRoom(r)', ROOM)
    verify_all([alice, bob], 10)
    wait(lambda: room_ready(bob), 'bob joined the encrypted room', debug=lambda: [bob.bodies()[-5:], alice.bodies()[-5:]])
    alice.send_room(ROOM, say('room secret alpha'))
    bob.wait_for('room secret alpha', 'room')
    ok('second member joins after both sides verify; room message decrypts')

    carol.js('(r) => window.__chatSocketAPI.joinRoom(r)', ROOM)
    verify_all(everyone, 16)
    wait(lambda: room_ready(carol), 'carol joined the encrypted room', 30, debug=lambda: [d.bodies()[-5:] for d in everyone])
    time.sleep(1)
    bob.send_room(ROOM, say('room secret beta'))
    alice.wait_for('room secret beta', 'room')
    carol.wait_for('room secret beta', 'room')
    assert not carol.has('room secret alpha')
    ok('third member is added by an MLS commit; reads new messages, not ones sent before joining')

    # Attachment: small and large.
    meta = alice.js(UPLOAD, [ROOM, FILE_NAME, FILE_MARK.decode(), 5000])
    wait(lambda: any(m['attachment'] and m['attachment'].get('filename') == FILE_NAME for m in bob.messages()), 'bob got attachment',
         debug=lambda: bob.messages()[-3:])
    got = bob.js(DOWNLOAD, meta['attachment_id'])
    assert got['size'] == 5000 and got['head'].startswith(FILE_MARK.decode()), got
    ok('attachment decrypts on another member with the original name, type and size')
    big = alice.js(UPLOAD, [ROOM, 'big-' + FILE_NAME, FILE_MARK.decode(), 8 * 1024 * 1024])
    wait(lambda: any(m['attachment'] and m['attachment'].get('filename') == 'big-' + FILE_NAME for m in carol.messages()), 'carol got big file', 40)
    got = carol.js(DOWNLOAD, big['attachment_id'])
    assert got['size'] == 8 * 1024 * 1024 and got['head'].startswith(FILE_MARK.decode()), got
    ok('8 MB attachment round-trips')

    # What the server holds.
    stored = [f for f in glob.glob(f'{RUN_DIR}/storage/**/*', recursive=True) if os.path.isfile(f)]
    assert stored
    for secret in [FILE_MARK.decode(), FILE_NAME]:
        hit = subprocess.run(['grep', '-rl', secret, RUN_DIR], capture_output=True, text=True).stdout.strip()
        assert hit == '', f'"{secret}" leaked into {hit}'
    row = sqlite3.connect(f'{RUN_DIR}/chat.db').execute(
        'SELECT * FROM attachments WHERE attachment_id = ?', (meta['attachment_id'],)).fetchone()
    assert row and 'application/octet-stream' in row and FILE_NAME not in map(str, row), row
    ok('server storage and attachment table hold only ciphertext; no file name, type or content')

    # Outsider cannot fetch the ciphertext at all; corrupted ciphertext is rejected by members.
    mallory = Device(browser, MALLORY).open('register')
    denied = mallory.js('''async (id) => { try { await window.__chatSocketAPI.fetchAttachmentUrl(id, true); return 'served'; } catch (e) { return String(e.message || e); } }''', meta['attachment_id'])
    assert denied != 'served', denied
    ok(f'non-member download refused ({denied[:60]})')
    target = max((f for f in stored if os.path.getsize(f) < 6000), key=os.path.getmtime)  # this run's small file
    data = bytearray(open(target, 'rb').read()); data[100] ^= 0xFF; open(target, 'wb').write(data)
    broken = bob.js('''async (id) => { try { await window.__chatSocketAPI.fetchAttachmentUrl(id, true); return 'served'; } catch (e) { return String(e.message || e); } }''', meta['attachment_id'])
    assert broken != 'served', broken
    ok(f'tampered ciphertext is rejected, not shown ({broken[:60]})')

    # Removal: bob leaves, the room rekeys, bob cannot read later traffic.
    bob.js('(r) => window.__chatSocketAPI.leaveRoom(r)', ROOM)
    time.sleep(2.5)
    alice.send_room(ROOM, say('room secret gamma after bob left'))
    carol.wait_for('room secret gamma after bob left', 'room')
    carol.send_room(ROOM, say('room secret delta after bob left'))
    alice.wait_for('room secret delta after bob left', 'room')
    time.sleep(1)
    assert not bob.has('gamma') and not bob.has('delta')
    ok('after a member leaves, the remaining members rekey and keep talking; the leaver sees nothing')

    rows = sqlite3.connect(f'{RUN_DIR}/chat.db').execute('SELECT content FROM messages WHERE room_name = ?', (ROOM,)).fetchall()
    assert rows and all(r[0].startswith('MLS') for r in rows)
    for secret in SECRETS:
        hit = subprocess.run(['grep', '-rl', secret, RUN_DIR], capture_output=True, text=True).stdout.strip()
        assert hit == '', f'"{secret}" leaked into {hit}'
    ok(f'{len(rows)} room rows are all MLS envelopes; no plaintext on disk')
    browser.close()
print('ROOM LIVE TEST PASSED')
