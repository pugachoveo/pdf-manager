# PDF Manager

Быстрый просмотрщик PDF для Windows и macOS. Tauri 2 (Rust) + PDF.js.

## Что умеет
- Открытие двойным кликом (ассоциация с .pdf), через Ctrl+O или перетаскиванием
- Рисует только видимые страницы, поэтому большие документы не тормозят
- Масштаб: Ctrl+колесо (вокруг курсора), Ctrl +/−, Ctrl+0 — по ширине
- Поиск по тексту (Ctrl+F), выделение и копирование текста, ссылки
- Поворот (Ctrl+R), пароли
- Помнит страницу, масштаб и поворот для каждого файла

## Разработка
```
npm install
npm run tauri dev     # приложение с горячей перезагрузкой
npm run tauri build   # установщик: src-tauri/target/release/bundle/
```
Нужны Node.js и Rust; на Windows ещё Visual Studio Build Tools (C++).
На Mac собирать на Mac: `npm run tauri build` даст `.app` и `.dmg`.

Тестовые PDF можно положить в `test-pdfs/` (не попадает в git) и открыть в браузере:
`npm run dev`, затем `http://localhost:1420/?open=/test-pdfs/file.pdf`.
