"""Screenshots of the main screens (for UI review). Usage: shots.py <outdir>"""
import sys, time, os
from playwright.sync_api import sync_playwright
from common import Device, launch, wait

out = sys.argv[1]; os.makedirs(out, exist_ok=True)
RUN = str(int(time.time()))[-5:]
A, B = f'maya{RUN}', f'omar{RUN}'
with sync_playwright() as p:
    browser = launch(p, media=True)
    pg = browser.new_context(ignore_https_errors=True, viewport={'width': 1360, 'height': 850}).new_page()
    pg.goto('https://127.0.0.1:5173/'); pg.wait_for_timeout(800); pg.screenshot(path=f'{out}/1-login.png')
    a = Device(browser, A); a.page.set_viewport_size({'width': 1360, 'height': 850}); a.open('register')
    b = Device(browser, B).open('register')
    a.nav('security'); a.page.wait_for_timeout(500); a.page.screenshot(path=f'{out}/2-security-new.png')
    a.send_dm(B, 'Hey, did you get the lab report?')
    a.page.wait_for_selector('#verify-confirm:not([disabled])'); a.page.wait_for_timeout(400); a.page.screenshot(path=f'{out}/3-verify.png')
    a.confirm_verification(); b.confirm_verification(); b.wait_for('lab report', 'private')
    b.send_dm(A, 'Yes, reading it now. Looks good.'); a.wait_for('Looks good', 'private')
    a.send_dm(B, 'Great, see you at 4.')
    a.js('(r) => window.__chatSocketAPI.createRoom(r)', f'oop{RUN}'); time.sleep(1)
    a.send_room(f'oop{RUN}', 'Welcome to the project room')
    a.nav('chats'); a.page.click(f'#ctx-dm-{B}'); a.page.wait_for_timeout(500); a.page.screenshot(path=f'{out}/4-chat.png')
    a.nav('people'); a.page.wait_for_timeout(500); a.page.screenshot(path=f'{out}/5-people.png')
    a.nav('rooms'); a.page.wait_for_timeout(500); a.page.screenshot(path=f'{out}/6-rooms.png')
    a.nav('history'); a.page.wait_for_timeout(500); a.page.screenshot(path=f'{out}/7-history.png')
    a.nav('security'); a.page.wait_for_timeout(500); a.page.screenshot(path=f'{out}/8-security.png', full_page=True)
    a.nav('lab'); a.page.wait_for_timeout(500); a.page.screenshot(path=f'{out}/9-lab.png')
    browser.close()
