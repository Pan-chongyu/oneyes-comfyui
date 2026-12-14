const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { once } = require('node:events');

module.exports = async ({ window, js, waitFor }) => {
    await waitFor(window, `document.documentElement.dataset.oneyesWindow===window.oneYesDesktop.platform && Boolean(document.querySelector('[data-testid="topbar-workflow-tabs"] [role="tab"]'))`);
    const layout = async () => js(`(()=>{
        const header=document.querySelector('[data-testid="topbar-workflow-tabs"]'),tab=header.querySelector('[role="tab"]'),account=header.querySelector('[data-testid="oneyes-account-button"]'),add=header.querySelector('.new-blank-workflow-button'),safe=navigator.windowControlsOverlay.getTitlebarAreaRect(),style=getComputedStyle(header);
        return {top:header.getBoundingClientRect().top,height:header.getBoundingClientRect().height,first:tab.getBoundingClientRect().left,right:account.getBoundingClientRect().right,width:innerWidth,safe:{x:safe.x,width:safe.width},overlay:navigator.windowControlsOverlay.visible,drag:style.getPropertyValue('app-region'),tab:getComputedStyle(tab).getPropertyValue('app-region'),account:getComputedStyle(account).getPropertyValue('app-region'),add:getComputedStyle(add).getPropertyValue('app-region'),fallback:getComputedStyle(document.querySelector('.oneyes-window-drag')).display,background:style.backgroundColor,root:getComputedStyle(document.documentElement).backgroundColor,overflow:document.documentElement.scrollWidth>innerWidth};
    })()`);
    for (const size of [[1440, 960], [740, 620]]) {
        window.setSize(...size);
        await waitFor(window, `innerWidth===${window.getContentBounds().width}`);
        const result = await layout();
        assert.equal(result.top, 0); assert.equal(result.height, 40);
        assert.equal(result.overlay, true);
        assert.equal(result.drag, 'drag'); assert.equal(result.tab, 'no-drag');
        assert.equal(result.account, 'no-drag'); assert.equal(result.add, 'no-drag');
        assert.equal(result.fallback, 'none'); assert.equal(result.overflow, false);
        assert.equal(result.background, result.root);
        assert.ok(result.first >= result.safe.x, 'Workflow tabs must clear native window buttons');
        if (process.platform === 'darwin') assert.ok(result.first >= 96);
        assert.ok(result.right <= result.safe.x + result.safe.width, 'Account controls must clear native caption buttons');
    }
    window.setSize(1440, 960);
    await waitFor(window, `innerWidth===${window.getContentBounds().width}`);
    if (process.platform !== 'linux') {
        const entered = once(window, 'enter-full-screen');
        window.setFullScreen(true);
        await entered;
        await waitFor(window, `document.documentElement.dataset.oneyesFullscreen==='true'`);
        assert.equal(await js(`parseFloat(getComputedStyle(document.querySelector('[data-testid="topbar-workflow-tabs"]')).paddingLeft)`), 4);
        const left = once(window, 'leave-full-screen');
        window.setFullScreen(false);
        await left;
        await waitFor(window, `document.documentElement.dataset.oneyesFullscreen==='false'`);
    }
    window.focus(); window.webContents.focus();
    await waitFor(window, `innerWidth===${window.getContentBounds().width} && document.visibilityState==='visible'`);
    await js(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))`);
    const count = await js(`document.querySelectorAll('[data-testid="workflow-tab-strip"] [role="tab"]').length`);
    const point = await js(`(()=>{const r=document.querySelector('.new-blank-workflow-button').getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
    assert.ok(await js(`Boolean(document.elementFromPoint(${point.x},${point.y})?.closest('.new-blank-workflow-button'))`), 'New workflow button must be unobstructed after leaving fullscreen');
    window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
    window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
    await waitFor(window, `document.querySelectorAll('[data-testid="workflow-tab-strip"] [role="tab"]').length===${count + 1}`);
    const originalBackground = (await layout()).background;
    const theme = await js(`(()=>{const style=document.documentElement.style,old=[style.getPropertyValue('--bg-color'),style.getPropertyValue('--fg-color')];style.setProperty('--bg-color','#f4f4f5');style.setProperty('--fg-color','#171718');return old})()`);
    assert.equal((await layout()).background, 'rgb(244, 244, 245)');
    await js(`(()=>{const style=document.documentElement.style,old=${JSON.stringify(theme)};['--bg-color','--fg-color'].forEach((key,index)=>old[index]?style.setProperty(key,old[index]):style.removeProperty(key))})()`);
    await waitFor(window, `getComputedStyle(document.querySelector('[data-testid="topbar-workflow-tabs"]')).backgroundColor===${JSON.stringify(originalBackground)}`);
    const position = await js(`window.comfyAPI.app.app.ui.settings.getSettingValue('Comfy.Workflow.WorkflowTabsPosition')`);
    await js(`window.comfyAPI.app.app.ui.settings.setSettingValueAsync('Comfy.Workflow.WorkflowTabsPosition','Sidebar')`);
    await waitFor(window, `!document.querySelector('[data-testid="topbar-workflow-tabs"]') && getComputedStyle(document.querySelector('.oneyes-window-drag')).display!=='none'`);
    assert.equal(await js(`document.querySelector('#vue-app').getBoundingClientRect().top`), 40, 'Hidden tabs must preserve a safe native drag area');
    await js(`window.comfyAPI.app.app.ui.settings.setSettingValueAsync('Comfy.Workflow.WorkflowTabsPosition',${JSON.stringify(position)})`);
    await waitFor(window, `Boolean(document.querySelector('[data-testid="topbar-workflow-tabs"]'))`);
    await js(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
    assert.match(await js(`window.oneYesDesktop.setWindowTheme({color:'invalid',symbolColor:'#ffffff'}).then(()=>'',e=>e.message)`), /窗口颜色无效/);
    if (process.env.COMFY_UI_SCREENSHOT) await fs.writeFile(process.env.COMFY_UI_SCREENSHOT.replace(/\.png$/, '-window.png'), (await window.webContents.capturePage()).toPNG());
    console.log('Integrated window: native controls, compact header, resize safe areas, fullscreen, hidden tabs, real new-tab click and theme changes passed.');
};
