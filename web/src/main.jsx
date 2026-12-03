import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

const app = import.meta.env.VITE_MOIL_PLATFORM === '1'
  ? import('./staging/Portal.jsx')
  : import('./App.jsx');

app.then(({ default: App }) => {
  createRoot(document.getElementById('root')).render(<App />);
});
