import { createRoot } from 'react-dom/client';
import { App } from './app.js';
import './styles.css';
import { theme } from './theme.js';

document.documentElement.dataset.theme = theme();
createRoot(document.getElementById('root')!).render(<App />);
