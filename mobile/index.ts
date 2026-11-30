// Фоновые задачи должны быть определены до регистрации компонента — ОС может запустить их без UI
import './src/tasks';
import { registerRootComponent } from 'expo';

import App from './App';

registerRootComponent(App);
