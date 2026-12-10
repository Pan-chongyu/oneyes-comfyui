const bridge = window.oneYesDesktop;
if (bridge) {
    const root = document.documentElement;
    root.dataset.oneyesWindow = bridge.platform;
    const drag = document.createElement('div');
    drag.className = 'oneyes-window-drag';
    drag.setAttribute('aria-hidden', 'true');
    document.body.append(drag);
    const update = state => { root.dataset.oneyesFullscreen = String(state.fullScreen); };
    bridge.onState(update);
    bridge.state().then(update);
    if (bridge.platform !== 'darwin') {
        const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        context.canvas.width = context.canvas.height = 1;
        const hex = color => {
            context.fillStyle = color;
            context.fillRect(0, 0, 1, 1);
            return '#' + [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map(value => value.toString(16).padStart(2, '0')).join('');
        };
        let previous = '';
        const theme = () => {
            const style = getComputedStyle(root);
            const colors = { color: hex(style.backgroundColor), symbolColor: hex(style.color) };
            const value = JSON.stringify(colors);
            if (value !== previous) { previous = value; void bridge.setWindowTheme(colors); }
        };
        const observer = new MutationObserver(theme);
        for (const element of [root, document.body]) observer.observe(element, { attributes: true, attributeFilter: ['style', 'class'] });
        theme();
    }
}
