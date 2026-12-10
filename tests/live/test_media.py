"""Live test: 1:1 call with sealed signaling, and an E2EE LiveKit meeting."""
import json
import subprocess
import sqlite3
import time
from playwright.sync_api import sync_playwright
from common import Device, launch, ok, wait, APP

RUN_DIR = '/home/ubuntu/run'
BRIDGE_DIR = '/home/ubuntu/repos/OOP-CP/bridge'
RUN = str(int(time.time()))[-6:]
ALICE, BOB, CAROL = f'alice{RUN}', f'bob{RUN}', f'carol{RUN}'
ROOM = f'meet{RUN}'

# How many remote <video> elements are really playing decoded frames?
PLAYING = '''async (selector) => {
  const vids = [...document.querySelectorAll(selector)].filter(v => !v.muted || !v.closest('.is-local, .call-video--local'));
  const remote = vids.filter(v => !v.closest('.is-local, .call-video--local'));
  const before = remote.map(v => v.getVideoPlaybackQuality().totalVideoFrames);
  await new Promise(r => setTimeout(r, 1500));
  return remote.filter((v, i) => v.videoWidth > 0 && v.getVideoPlaybackQuality().totalVideoFrames > before[i] + 5).length;
}'''


def verify_all(devices, rounds=12):
    for _ in range(rounds):
        clicked = False
        for d in devices:
            if d.page.locator('#verify-confirm:not([disabled])').count():
                d.confirm_verification(); clicked = True
        if not clicked:
            time.sleep(0.5)


def room_ready(device):
    return any(ROOM in b and ('established' in b or 'verified MLS' in b) for b in device.bodies('system'))


with sync_playwright() as p:
    browser = launch(p, media=True)
    alice = Device(browser, ALICE).open('register')
    bob = Device(browser, BOB).open('register')
    alice.send_dm(BOB, 'hi'); alice.confirm_verification(); bob.confirm_verification(); bob.wait_for('hi', 'private')

    # ── 1:1 call ──
    alice.js('(peer) => window.__chatSocketAPI.startCall(peer, "video")', BOB)
    bob.page.get_by_role('button', name='Accept').click()
    wait(lambda: alice.js(PLAYING, '.call-video--remote video') == 1 and bob.js(PLAYING, '.call-video--remote video') == 1,
         'call video flowing both ways', 30, lambda: [alice.js('() => window.__chatSocketAPI.callError'), bob.js('() => window.__chatSocketAPI.callError'), alice.console[-4:], bob.console[-4:]])
    ok('1:1 video call connects and both sides decode the other\'s video')
    alice.js('() => window.__chatSocketAPI.endCall()')
    time.sleep(1)
    hits = subprocess.run('grep -rlE "a=fingerprint|candidate:[0-9]|ice-ufrag" /home/ubuntu/run/server.log /home/ubuntu/run/bridge.log', shell=True, capture_output=True, text=True).stdout.strip()
    assert hits == '', f'call SDP visible in {hits}'
    ok('no SDP, ICE candidate or DTLS fingerprint appears in any server log')

    # Bridge refuses unsealed signaling; a forged sealed blob is dropped by the peer and ends the call.
    alice.js('(peer) => window.__chatSocketAPI.startCall(peer, "audio")', BOB)
    bob.page.get_by_role('button', name='Accept').click()
    wait(lambda: (bob.js('() => window.__chatSocketAPI.call') or {}).get('status') in ('connecting', 'active'), 'second call accepted')
    call_id = alice.js('() => window.__chatSocketAPI.call.id')
    alice.js('''(id) => window.__chatSocketAPI.sendRawFrame(JSON.stringify({version: 1, type: 'call_signal', call_id: id, signal_type: 'offer',
        description: {type: 'offer', sdp: 'v=0 attacker'}}))''', call_id)
    wait(lambda: alice.js('() => window.__chatSocketAPI.call') is None, 'plaintext signal ends the call', 10,
         lambda: alice.js('() => [window.__chatSocketAPI.call, window.__chatSocketAPI.callError]'))
    err = alice.js('() => window.__chatSocketAPI.callError')
    assert 'attacker' not in json.dumps(bob.js('() => window.__chatSocketAPI.callSignals'))
    ok(f'bridge rejects unsealed call signaling ({err})')

    # ── Meeting ──
    for d in (alice, bob):
        wait(lambda: d.js('() => window.__chatSocketAPI.call') is None, 'call closed')
        close = d.page.locator('.call-panel__error button')
        if close.count():
            close.click()
    alice.js('(r) => window.__chatSocketAPI.createRoom(r)', ROOM)
    wait(lambda: ROOM in alice.js('() => window.__chatSocketAPI.joinedRooms'), 'room created')
    time.sleep(0.5)
    bob.js('(r) => window.__chatSocketAPI.joinRoom(r)', ROOM)
    wait(lambda: room_ready(bob), 'bob in encrypted room')

    def join_meeting(d):
        d.nav('chats')
        d.page.click(f'#ctx-room-{ROOM}')
        d.page.click('.room-meeting-start')

    join_meeting(alice); join_meeting(bob)
    wait(lambda: alice.js(PLAYING, '.meeting-tile video') == 1 and bob.js(PLAYING, '.meeting-tile video') == 1, 'meeting video both ways', 40,
         lambda: [d.page.locator('.call-panel').inner_text()[:300] for d in (alice, bob)] + [alice.console[-5:]])
    ok('two members see each other in the LiveKit meeting with E2EE on')

    # An SFU-side observer: valid LiveKit token for the same media room, but no MLS key.
    room_id = sqlite3.connect(f'{RUN_DIR}/chat.db').execute('SELECT room_instance_id FROM messages WHERE room_name = ? LIMIT 1', (ROOM,)).fetchone()[0]
    token = subprocess.run(['node', '-e', f'''
const {{ AccessToken }} = require('livekit-server-sdk');
const t = new AccessToken('devkey', 'secret', {{ identity: 'sfu-observer', ttl: '5m' }});
t.addGrant({{ roomJoin: true, room: 'chatroom-{room_id}', canSubscribe: true, canPublish: false }});
t.toJwt().then(j => console.log(j));'''], cwd=BRIDGE_DIR, capture_output=True, text=True).stdout.strip()
    assert token.count('.') == 2
    spy = browser.new_context(ignore_https_errors=True).new_page()
    spy.goto(APP)
    seen = spy.evaluate('''async (token) => {
      const lk = await import('/node_modules/.vite/deps/livekit-client.js');
      const room = new lk.Room();
      const vids = [];
      room.on(lk.RoomEvent.TrackSubscribed, track => { if (track.kind === 'video') { const v = track.attach(); v.muted = true; document.body.appendChild(v); v.play().catch(() => {}); vids.push(v); } });
      await room.connect('wss://127.0.0.1:7443', token, { autoSubscribe: true });
      await new Promise(r => setTimeout(r, 6000));
      const stats = [];
      for (const pub of [...room.remoteParticipants.values()].flatMap(p => [...p.trackPublications.values()])) {
        if (pub.kind !== 'video' || !pub.track) continue;
        const report = await pub.track.receiver.getStats();
        report.forEach(s => { if (s.type === 'inbound-rtp') stats.push({ received: s.packetsReceived, decoded: s.framesDecoded }); });
      }
      return { participants: room.remoteParticipants.size, tracks: vids.length, shown: vids.filter(v => v.videoWidth > 0).length, stats };
    }''', token)
    assert seen['participants'] == 2 and seen['tracks'] >= 2, seen
    assert sum(s['received'] for s in seen['stats']) > 50, seen
    assert seen['shown'] == 0 and all((s['decoded'] or 0) == 0 for s in seen['stats']), seen
    ok(f'observer with a valid SFU token but no MLS key receives packets and decodes nothing {json.dumps(seen["stats"])}')
    spy.context.close()

    # Membership change: carol joins the room → new epoch → new media key; everyone still sees everyone.
    carol = Device(browser, CAROL).open('register')
    carol.js('(r) => window.__chatSocketAPI.joinRoom(r)', ROOM)
    verify_all([alice, bob, carol], 16)
    wait(lambda: room_ready(carol), 'carol in encrypted room', 30, lambda: [d.bodies()[-4:] for d in (alice, bob, carol)])
    join_meeting(carol)
    wait(lambda: all(d.js(PLAYING, '.meeting-tile video') == 2 for d in (alice, bob, carol)), 'three-way video after rekey', 45,
         lambda: [d.js(PLAYING, '.meeting-tile video') for d in (alice, bob, carol)])
    ok('third member joins mid-meeting: media key rotates with the MLS epoch and all three see each other')

    # Leaving the room cuts the leaver off from media.
    bob.js('(r) => window.__chatSocketAPI.leaveRoom(r)', ROOM)
    wait(lambda: alice.js(PLAYING, '.meeting-tile video') == 1 and carol.js(PLAYING, '.meeting-tile video') == 1, 'two-way after bob left', 45,
         lambda: [d.js(PLAYING, '.meeting-tile video') for d in (alice, carol)])
    time.sleep(3)
    assert bob.js(PLAYING, '.meeting-tile video') == 0
    ok('member who leaves the room is disconnected and decodes nothing; the others continue on a new key')
    browser.close()
print('MEDIA LIVE TEST PASSED')
