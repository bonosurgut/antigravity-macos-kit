# Antigravity macOS Kit

Готовый набор плагинов и скилла для **Google Antigravity** на **macOS**:

1. **Session Cockpit (`plugins/antigravity-ru-cockpit`)** — боковая панель для macOS:
   - живой индикатор заполнения контекста (`512k`), счётчик автосжатий и «Рентген контекста» (`Rules / You / AI / Files/Tools`);
   - остаток квот подписки (`5h / 7d`) по пулам **Gemini** и **Claude** со временем сброса;
   - кнопка **Handoff Now** и автопереход в новую чистую сессию того же проекта (включая исправленный MCP-сервер `handoff` под лимит длины имени инструмента Antigravity 64 символа и стабильные хуки без падения `ScrubInternalFields`).
2. **Finder Reveal (`plugins/finder-reveal`)** — встроенная интерактивная карточка (`MCP App`) прямо в ленте чата для любого созданного файла или артефакта:
   - синяя кнопка **«Показать в Finder»** (открывает Finder с выделенным файлом через `open -R`);
   - кнопка **«Открыть»** (только для безопасных документов, картинок, медиа и папок внутри домашней папки пользователя — скрипты и исполняемые файлы напрямую не запускаются);
   - кнопка **«Копировать путь»**;
   - адаптируется под светлую и тёмную тему Antigravity.
3. **Скилл `handoff` (`skills/handoff`)** — быстрая эстафета контекста за 3 хода в `docs/handoffs/` или `docs/superpowers/handoffs/`, которую использует кнопка **Handoff Now**.

---

## Требования

- **macOS**
- **Google Antigravity**
- **Node.js 18+** и **npm** (проверить: `node -v`)

---

## Быстрая установка (одна команда)

```bash
git clone https://github.com/bonosurgut/antigravity-macos-kit.git ~/antigravity-macos-kit \
  && cd ~/antigravity-macos-kit \
  && ./install.sh
```

Что сделает `install.sh`:
1. Скопирует плагины в `~/.gemini/config/plugins/{antigravity-ru-cockpit,finder-reveal}` и скилл в `~/.gemini/config/skills/handoff`.
2. Установит зависимости `finder-reveal` (`npm ci`) и соберёт встроенный интерфейс карточки (`ui/dist/card.html`).
3. Прогонит все **11 автотестов** обоих плагинов (`8` тестов Cockpit + `3` теста Finder Reveal).
4. Аккуратно допишет в `~/.gemini/GEMINI.md` правила для кнопки Finder и одноразовой кнопки `[Session Cockpit](sidecar://antigravity-ru-cockpit/cockpit/)` внизу первого ответа каждого нового чата (с резервной копией `~/.gemini/GEMINI.md.bak-antigravity-kit`; повторный запуск не создаёт дублей).

После установки **перезапустите Antigravity** (или откройте новый чат).

> Если вы не хотите автоматически менять `~/.gemini/GEMINI.md`, запустите `./install.sh --no-rule` и скопируйте текст правила из [`rules/finder-reveal-rule.md`](rules/finder-reveal-rule.md) вручную.

---

## Как пользоваться

- **Открыть Session Cockpit:** в окне Antigravity нажмите **Toggle Overview Panel → Plugins → Session Cockpit** (или в чате кликните по ссылке вида `[Session Cockpit](sidecar://antigravity-ru-cockpit/cockpit/)`).
- **Перейти в чистый чат при заполнении памяти:** нажмите **Handoff Now** в панели Session Cockpit (или напишите `/handoff`).
- **Открыть созданный файл в Finder:** когда агент создаёт итоговый документ (`.docx`, `.pdf`, `.xlsx`, `.zip`, картинку, отчёт), прямо в чате появляется карточка с кнопкой **«Показать в Finder»**.

---

## Обновление

```bash
cd ~/antigravity-macos-kit && git pull && ./install.sh
```

## Удаление

```bash
cd ~/antigravity-macos-kit && ./uninstall.sh
```

*(Добавить флаг `--with-handoff`, если нужно также удалить скилл `handoff`.)*
