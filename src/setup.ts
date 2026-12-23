import { mount } from 'svelte';
import '@fontsource-variable/unbounded/index.css';
import '@fontsource-variable/ibm-plex-sans/index.css';
import './styles.css';
import Setup from './Setup.svelte';
import Update from './Update.svelte';

window.addEventListener('contextmenu', (event) => event.preventDefault(), true);
const target = document.getElementById('app')!;
if (location.hash === '#resume') mount(Update, { target });
else mount(Setup, { target });
