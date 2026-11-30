'use strict';
/**
 * Localiza o Client.txt do Path of Exile 2 apenas olhando o disco
 * (pastas padrão da GGG, Steam e Epic). Não consulta o processo do jogo.
 *
 * Windows: Documentos do usuário e pastas padrão de instalação.
 * Linux: pasta do jogo dentro do Steam (Proton) e o prefixo do Proton como reserva.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LOG_NAMES = ['LatestClient.txt', 'Client.txt', 'KakaoClient.txt'];
const POE2_STEAM_APPID = '2694490';
const IS_WIN = process.platform === 'win32';

function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function subdirs(p) {
  try {
    return fs
      .readdirSync(p, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

function drives() {
  if (!IS_WIN) return [];
  const list = [];
  for (let c = 67; c <= 90; c++) {
    const d = String.fromCharCode(c) + ':\\';
    if (exists(d)) list.push(d);
  }
  return list;
}

/** Pastas do Steam, incluindo bibliotecas extras do libraryfolders.vdf. */
function steamLibraries() {
  const roots = [];
  if (IS_WIN) {
    roots.push('C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam');
    for (const d of drives()) roots.push(path.join(d, 'Steam'), path.join(d, 'SteamLibrary'));
  } else if (process.platform === 'linux') {
    const home = os.homedir();
    roots.push(
      path.join(home, '.steam', 'steam'),
      path.join(home, '.local', 'share', 'Steam'),
      // Steam Flatpak e Snap.
      path.join(home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam'),
      path.join(home, 'snap', 'steam', 'common', '.local', 'share', 'Steam'),
      // Bibliotecas comuns fora da pasta padrão.
      path.join(home, 'Steam'),
      path.join(home, 'SteamLibrary'),
    );
  }

  const found = [];
  for (const root of roots) {
    if (exists(path.join(root, 'steamapps'))) found.push(root);
    const vdf = path.join(root, 'steamapps', 'libraryfolders.vdf');
    if (!exists(vdf)) continue;
    try {
      const text = fs.readFileSync(vdf, 'utf8');
      for (const m of text.matchAll(/"path"\s+"([^"]+)"/g)) {
        // No Windows o VDF escapa as barras; no Linux os caminhos já são POSIX.
        found.push(IS_WIN ? m[1].replace(/\\\\/g, '\\') : m[1]);
      }
    } catch {
      /* ignora */
    }
  }
  // Biblioteca removida ou unidade desconectada não entra na varredura.
  return unique(found).filter((p) => exists(path.join(p, 'steamapps')));
}

/**
 * The folder list is computed once and kept for 10 minutes: building it looks at every drive letter, and a
 * disconnected network drive can freeze the app for several seconds on each call (automatic mode calls every 15 s).
 */
let foldersCache = { at: 0, list: [] };

function gameFolders() {
  if (foldersCache.list.length && Date.now() - foldersCache.at < 10 * 60 * 1000) return foldersCache.list;
  const folders = [];
  for (const lib of steamLibraries()) {
    // Instalação do jogo (é onde o cliente do Linux grava logs/Client.txt).
    folders.push(path.join(lib, 'steamapps', 'common', 'Path of Exile 2'));
    folders.push(path.join(lib, 'steamapps', 'common', 'PathOfExile2'));
    // Reserva: alguns clientes/versões gravam o log em Documentos dentro do prefixo do Proton.
    const users = path.join(lib, 'steamapps', 'compatdata', POE2_STEAM_APPID, 'pfx', 'drive_c', 'users');
    for (const user of subdirs(users)) folders.push(path.join(users, user, 'Documents', 'My Games', 'Path of Exile 2'));
  }
  if (IS_WIN) {
    for (const d of drives()) {
      folders.push(path.join(d, 'Program Files (x86)', 'Grinding Gear Games', 'Path of Exile 2'));
      folders.push(path.join(d, 'Program Files', 'Grinding Gear Games', 'Path of Exile 2'));
      folders.push(path.join(d, 'Grinding Gear Games', 'Path of Exile 2'));
      folders.push(path.join(d, 'Games', 'Path of Exile 2'));
      folders.push(path.join(d, 'Program Files', 'Epic Games', 'PathOfExile2'));
      folders.push(path.join(d, 'Epic Games', 'PathOfExile2'));
    }
  } else if (process.platform === 'linux') {
    // Instalações fora do Steam (Lutris/Heroic) e o caso de o prefixo do Wine estar mapeado em Documentos.
    folders.push(path.join(os.homedir(), 'Documents', 'My Games', 'Path of Exile 2'));
    folders.push(path.join(os.homedir(), 'Games', 'Path of Exile 2'));
  }
  foldersCache = { at: Date.now(), list: unique(folders) };
  return foldersCache.list;
}

/** Returns the candidates found, most recently modified first. */
function findClientLogs() {
  const found = [];
  const seen = new Set();
  for (const folder of gameFolders()) {
    for (const name of LOG_NAMES) {
      const file = path.join(folder, 'logs', name);
      try {
        const st = fs.statSync(file);
        if (!st.isFile()) continue;
        // ~/.steam/steam e ~/.local/share/Steam apontam para o mesmo lugar: não duplica o candidato.
        let key = file;
        try {
          key = fs.realpathSync(file);
        } catch {
          /* usa o caminho original */
        }
        if (seen.has(key)) continue;
        seen.add(key);
        found.push({ file, mtime: st.mtimeMs, size: st.size });
      } catch {
        /* does not exist */
      }
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  return found;
}

module.exports = { findClientLogs };
