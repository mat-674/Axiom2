import { mount } from 'svelte';
import '@fontsource-variable/unbounded/index.css';
import '@fontsource-variable/ibm-plex-sans/index.css';
import '@fontsource-variable/ibm-plex-sans/wght-italic.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource-variable/inter/index.css';
import './styles.css';
import App from './App.svelte';

mount(App, { target: document.getElementById('app')! });
