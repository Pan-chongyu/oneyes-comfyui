const bridge = window.oneYesDesktop;
function render({ runtime }) {
    const failed = runtime.status === 'error';
    document.getElementById('status').textContent = failed ? runtime.message : '';
    document.getElementById('startup-error').hidden = !failed;
    document.getElementById('splash-loader').hidden = failed;
}
document.getElementById('retry').onclick = () => bridge.launch().catch(() => {});
document.getElementById('data').onclick = () => bridge.openData();
bridge.onState(render);
bridge.state().then(render);
