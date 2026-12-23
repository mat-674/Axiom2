import { mount } from 'svelte';
import '@fontsource-variable/unbounded/index.css';
import '@fontsource-variable/ibm-plex-sans/index.css';
import '@fontsource-variable/ibm-plex-sans/wght-italic.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource-variable/inter/index.css';
import './styles.css';
import App from './App.svelte';
import { ws } from './lib/workspace.svelte.ts';

// Android WebView needs the uncancelled event for its selection toolbar.
// Sidebar rows handle their own menu on both platforms.
window.addEventListener('contextmenu', (event) => {
  if (!ws.runtimes.android) event.preventDefault();
}, true);
mount(App, { target: document.getElementById('app')! });
