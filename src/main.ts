import { mount } from 'svelte';
import '@fontsource-variable/unbounded/index.css';
import '@fontsource-variable/ibm-plex-sans/index.css';
import '@fontsource-variable/ibm-plex-sans/wght-italic.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource-variable/inter/index.css';
import './styles.css';
import App from './App.svelte';

// Suppress WebView's menu, not the sidebar's own right-click handlers.
window.addEventListener('contextmenu', (event) => event.preventDefault(), true);
mount(App, { target: document.getElementById('app')! });
