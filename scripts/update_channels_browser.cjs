const {chromium} = require('./browser_smoke/node_modules/playwright');
const fs = require('node:fs');
const assert = require('node:assert/strict');
(async () => {
  const [base, output, old, stable, rc, peerTrace, mode] = process.argv.slice(2);
  const direct = mode === 'direct';
  const stableOnly = mode === 'stable';
  const betaSource = stableOnly && old.startsWith('3.4.0-beta.2+');
  const deskCommands = () => JSON.parse(fs.readFileSync(peerTrace, "utf8"));
  const browser = await chromium.launch({headless:true});
  const page = await browser.newPage({viewport:{width:1024,height:900}});
  async function waitIdle() {
    const until=Date.now()+30000;
    while(true) {
      const d=await(await page.request.get(base+'/api/update/idle')).json();
      if(d.idle) return;
      if(Date.now()>until) throw Error('Bridge did not become idle');
      await new Promise(r=>setTimeout(r,250));
    }
  }
  try {
    const nav = name => page.locator('.main-nav').getByRole('button', {name, exact:true}).click();
    const category = name => page.locator('.settings-nav').getByRole('button', {name, exact:true}).click();
    if (betaSource) {
      // This published bridge treats an idle LUMA WebSocket as a busy worker.
      await page.goto(base + '/');
      await nav('Settings');
      await category('Connection and system');
      await page.getByText('Installed: ' + old, {exact:true}).waitFor();
      const idle = await (await page.request.get(base + '/api/update/idle')).json();
      assert.equal(idle.idle, false);
    }
    await page.goto(base + '/settings.html');
    await page.getByText('Установлено: ' + old, {exact:true}).waitFor();
    async function waitVersion(version) {
      const deadline=Date.now()+55000, history=[];
      while (true) {
        try {
          const d=await(await page.request.get(base+'/api/update/status', {timeout:1500})).json();
          history.push(d);
          if(d.current===version && d.phase==='completed' && (!stableOnly || d.landing === '/')) {
            break;
          }
          if(d.phase==='failed'||d.phase==='rolled_back') throw Error(JSON.stringify(d));
        } catch(error) {if(String(error).includes('phase')) throw error;}
        if(Date.now()>deadline) {fs.writeFileSync(output+'/status-history.json',JSON.stringify(history,null,2));throw Error('Version timeout '+version);}
        await new Promise(r=>setTimeout(r,250));
      }
      if (!stableOnly) {
        await page.goto(base+'/settings.html');
        await page.getByText('Установлено: '+version, {exact:true}).waitFor();
      }
    }
    let beforeLuma;
    if (stableOnly) {
      assert.equal(await page.locator('#test-updates').isChecked(), betaSource);
      await page.locator('#update-check').click();
      await page.locator('#update-start:not([disabled])').waitFor();
      assert.ok((await page.locator('#update-version').textContent()).includes('v'+stable.split('+')[0]));
      await waitIdle();
      beforeLuma = deskCommands();
      await page.locator('#update-start').click();
      await waitVersion(stable);
    } else if (direct) {
      await page.setViewportSize({width:1440,height:900});
      await page.goto(base + '/');
      await page.locator('.sidebar-version').getByText(old.split('+')[0], {exact:true}).waitFor();
      await page.goto(base + '/settings.html');
    } else {
      await page.locator('#update-check').click();
      await page.locator('#update-start:not([disabled])').waitFor();
      assert.ok((await page.locator('#update-version').textContent()).includes('v'+stable.split('+')[0]));
      await waitIdle();
      await page.locator('#update-start').click();
      await waitVersion(stable);
    }
    if (!stableOnly) {
      await page.locator('#update-check').click();
      await page.getByText('Новых обновлений в выбранном канале нет.', {exact:true}).waitFor();
      assert.equal(await page.locator('#update-start').isEnabled(), false);
      const channel=page.locator('#test-updates');
      assert.equal(await channel.isChecked(), false);
      const writes=[]; page.on('request', r=>{if(r.method()==='POST') writes.push(r.url());});
      await channel.check();
      await page.getByText('Настройка сохранена. Нажмите «Проверить обновления».', {exact:true}).waitFor();
      assert.equal(writes.filter(u=>u.endsWith('/api/update/start')||u.endsWith('/api/update/check')).length,0);
      await page.locator('#update-check').click();
      await page.locator('#update-start:not([disabled])').waitFor();
      assert.match(await page.locator('#update-version').textContent(), /-rc\.|-beta\./);
      await page.screenshot({path:output+'/channel-before-rc.png', fullPage:true});
      await waitIdle();
      beforeLuma = peerTrace ? deskCommands() : null;
      await page.locator('#update-start').click();
      await waitVersion(rc);
      await channel.waitFor();
      await page.waitForFunction(()=>document.querySelector('#test-updates').checked);
      await page.screenshot({path:output+'/channel-after-restart.png', fullPage:true});
    }
    if (peerTrace) {
      const assets = [], errors = [], sent = [], statuses = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('response', response => {
        if (response.ok()) assets.push(new URL(response.url()).pathname);
      });
      page.on('websocket', ws => {
        ws.on('framesent', frame => sent.push(JSON.parse(frame.payload)));
        ws.on('framereceived', frame => {
          const message = JSON.parse(frame.payload);
          if (message.status) statuses.push(message.status);
        });
      });
      await page.setViewportSize({width: 1440, height: 900});
      await page.goto(base + '/');
      assert.equal(await page.title(), 'LUMA · ma2-panel');
      if (stableOnly) {
        const [root, alias] = await Promise.all([page.request.get(base + '/'), page.request.get(base + '/luma/')]);
        assert(root.ok() && alias.ok());
        assert.equal(await root.text(), await alias.text());
      }
      if (stableOnly) {
        await page.getByTitle('grandMA2 · MA2 login confirmed', { exact: true }).waitFor();
        assert.equal(statuses.at(-1)?.mock, false);
        assert.equal(statuses.at(-1)?.hall_trial, false);
        assert.equal(statuses.at(-1)?.live_luma, true);
        const idle = await (await page.request.get(base + '/api/update/idle')).json();
        assert.equal(idle.idle, true, 'A passive LUMA WebSocket must allow update admission');
        assert.deepEqual(sent, []);
        assert.deepEqual(deskCommands().slice(beforeLuma.length).filter(command => /^At /.test(command)), [],
          'LUMA startup must send no intensity commands');
        assert(assets.some(path => /^\/luma\/assets\/index-[\w-]+\.js$/.test(path)));
        assert(assets.some(path => /^\/luma\/assets\/index-[\w-]+\.css$/.test(path)));
        await page.goto(base + '/luma/?setup=1');
        assert.equal(await page.title(), 'LUMA · ma2-panel');
        const wizard = page.getByRole('dialog');
        await wizard.getByRole('button', { name: 'Continue', exact: true }).click();
        await wizard.getByText(/Connected to grandMA2 .* · User luma-ci/).waitFor();
        await wizard.getByRole('button', {name:'Close', exact:true}).click();
      } else {
        const connect = page.getByRole('button', { name: 'Connect to MA2', exact: true });
        await connect.waitFor();
        assert.equal(statuses.at(-1)?.mock, false);
        assert.equal(statuses.at(-1)?.hall_trial, true);
        assert.deepEqual(sent, []);
        assert.deepEqual(deskCommands(), beforeLuma, 'LUMA startup must send no Telnet commands');
        assert(assets.some(path => /^\/luma\/assets\/index-[\w-]+\.js$/.test(path)));
        assert(assets.some(path => /^\/luma\/assets\/index-[\w-]+\.css$/.test(path)));
        if (direct) {
          await page.goto(base + '/luma/?setup=1');
          assert.equal(await page.title(), 'LUMA · ma2-panel');
          const wizard = page.getByRole('dialog');
          await wizard.getByRole('button', { name: 'Continue', exact: true }).click();
          await wizard.getByText('Waiting to connect', {exact:true}).waitFor();
          assert.equal(statuses.at(-1)?.ma2, 'manual_off');
          assert.deepEqual(deskCommands(), beforeLuma, 'Opening Setup must keep Telnet closed');
          await wizard.getByRole('button', {name: 'Connect to MA2', exact:true}).click();
          await wizard.getByText(/Connected to grandMA2 .* · User luma-ci/).waitFor();
          await wizard.getByRole('button', {name:'Close', exact:true}).click();
        } else {
          await connect.click();
        }
        assert.deepEqual(sent.filter(({a}) => a === 'link_connect').map(({a}) => a), ['link_connect']);
      }
      await page.getByTitle('grandMA2 · MA2 login confirmed', { exact: true }).waitFor();
      assert.equal(statuses.at(-1)?.login?.USER, 'luma-ci');
      await page.locator('[data-fixture="1"]').click();
      await page.getByRole('radio', {name: 'Control', exact: true}).click();
      const dimmer = page.getByRole('region', {name: 'Dimmer', exact: true});
      const slider = dimmer.getByRole('slider', {name: 'Dimmer', exact: true});
      await slider.waitFor();
      assert.equal(await slider.getAttribute('aria-valuetext'), 'Unknown value');
      const sentBeforeArrow = sent.length;
      await slider.press('ArrowUp');
      assert.deepEqual(sent.slice(sentBeforeArrow), [], 'Unknown brightness must not send a command');
      const deskBeforePreset = deskCommands().length;
      await dimmer.getByRole('button', {name: '50%', exact: true}).click();
      const deadline = Date.now() + 5000;
      const intensityCommands = () => deskCommands().slice(deskBeforePreset).filter(command => /^At /.test(command));
      while (!intensityCommands().length && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.deepEqual(intensityCommands(), ['At 50'], 'One explicit dimmer command must reach the isolated external peer');
      assert.deepEqual(sent.filter(({a}) => a === 'dim').map(({v}) => v), [50]);
      await nav('Settings');
      const classicResp = await page.request.get(base + '/index.html');
      assert(classicResp.ok(), 'Classic panel fallback /index.html must remain served');
      if (direct || stableOnly) {
        await category('Updates');
        await page.getByRole('heading', {name:'Program update', exact:true}).waitFor();
        const testChannel = page.getByRole('switch', {name:'Receive test updates'});
        await testChannel.waitFor();
        assert.equal(await testChannel.isChecked(), betaSource || !stableOnly);
        const check = page.waitForResponse(response => response.url().endsWith('/api/update/check') && response.ok());
        await page.getByRole('button', {name:'Check for updates', exact:true}).click();
        await check;
        await page.getByText('No newer updates are available in the selected channel.', {exact:true}).waitFor();
        await category('Permissions');
        await page.getByRole('button', {name:'Advanced restrictions'}).click();
        assert.equal(await page.getByRole('textbox', {name:'Allowed fixtures', exact:true}).inputValue(), '1');
        await category('Diagnostics');
        await page.getByRole('heading', {name:'Diagnostics', exact:true}).waitFor();
        await page.locator('.diag-log-list').waitFor();
        assert.match(await page.locator('.diag-log-list').innerText(), /\d{2}:\d{2}:\d{2}[\s\S]*select_fixtures/);
        await nav('Layout');
        await page.getByRole('button', {name:'MA2 Layout XML', exact:true}).click();
        const xml = page.getByRole('dialog');
        await xml.getByText('Load from MA2', {exact:true}).waitFor();
        await xml.getByText('Export to MA2', {exact:true}).click();
        const [download] = await Promise.all([
          page.waitForEvent('download'),
          xml.getByRole('button', {name:'Download XML for MA2', exact:true}).click(),
        ]);
        assert.match(fs.readFileSync(await download.path(), 'utf8'), /<MA[\s>]/);
      }
      assert.deepEqual(errors, []);
      await page.screenshot({path: output + '/luma-delivered.png', fullPage:true});
    }
    fs.writeFileSync(output+'/browser.json', JSON.stringify({old,stable,rc,buttons:'passed',
      stableExcludesRC: !stableOnly, testUpdates: betaSource || !stableOnly, preferencePersists: true},null,2));
  } catch(error) {await page.screenshot({path:output+'/failure.png',fullPage:true});fs.writeFileSync(output+'/failure.txt',await page.locator('body').innerText());throw error;} finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
