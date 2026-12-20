import { mount } from 'svelte';
import '@fontsource-variable/unbounded/index.css';
import '@fontsource-variable/ibm-plex-sans/index.css';
import './styles.css';
import Setup from './Setup.svelte';

window.addEventListener('contextmenu', (event) => event.preventDefault(), true);
mount(Setup, { target: document.getElementById('app')! });
