@echo off
rem Lokale Vorschau Spielbereich (ODERLAND-Kampagne). Nichts wird veroeffentlicht.
cd /d "%~dp0.."
set SPIEL_LISTE_OFFEN=ja
npx netlify dev --offline --no-open --port 8899 --target-port 8099 --command "npx @11ty/eleventy --serve --port 8099"
