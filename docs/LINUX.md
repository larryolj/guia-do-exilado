# Linux (beta)

O Guia do Exilado foi feito para Windows. No Linux ele funciona com o Path of Exile 2 rodando pelo
**Proton/Steam**, com as limitações abaixo.

## Requisitos

- Sessão **X11/XWayland**. Os overlays (HUD, popups) só podem ser posicionados em X11: no Wayland nativo o
  compositor ignora a posição das janelas. O app força `--ozone-platform=x11` quando existe `DISPLAY`
  (pelo `--ozone-platform=x11` do script e do AppImage). `GDE_OZONE_PLATFORM=wayland` permite testar o
  modo nativo, sem promessa de posicionamento.
- `xprop` (vem com o Xorg/XWayland na maioria das distros) para saber qual janela está na frente. Sem ele o
  app assume que o jogo está sempre em foco (`GDE_X11_FOCUS=0` desliga a detecção de propósito).
- `libX11.so.6` e `libXtst.so.6` para enviar teclas ao jogo (XTest). Costumam já estar instalados; sem eles os
  atalhos que digitam ficam desativados (`GDE_X11_KEYS=0` desliga o envio de propósito).
- `wl-clipboard` (`wl-paste`/`wl-copy`) ou `xclip`/`xsel` para a área de transferência. Sem nenhum deles vale
  a área de transferência do próprio Electron.

## O que funciona

- Guia, HUD, leitura do `Client.txt`, mapas, layouts de área, menu de regex e a janela de preço.
- Item info com o item copiado no jogo (`Ctrl+Alt+C`) e o processamento do que é copiado no jogo.
- Detecção da janela do jogo (X11) para mostrar o HUD, esconder os overlays e registrar os atalhos só com o
  jogo na frente.
- **Envio de teclas ao jogo** via XTest: omnikey (CapsLock), chat macros e `/hideout`, checagem de preço
  automática, comparação com o PoB e o ESC segurado para abrir o Guia.

## O que ainda não funciona

- **Atualização automática:** as releases são EXEs do Windows. Baixe o AppImage na página de Releases.
- **gamescope/Steam Deck:** o overlay externo não aparece dentro do gamescope.

## Rodar

```bash
npm ci
npm run build
npm run electron
```

`npm run dev` (Angular + Electron juntos) também funciona: o processo principal já força X11 quando há
`DISPLAY`.

## Empacotar (AppImage)

```bash
npm run dist:linux   # ou: npm run appimage
```

O AppImage é gerado em `release/`:

```text
release/Guia do Exilado-0.8.4-x86_64.AppImage
```

```bash
chmod +x "release/Guia do Exilado-0.8.4-x86_64.AppImage"
"./release/Guia do Exilado-0.8.4-x86_64.AppImage"
```

Em máquina sem FUSE, rode com `--appimage-extract-and-run`. O `.desktop` já passa
`--ozone-platform=x11`; ao chamar o binário direto na mão, passe esse flag também — sem ele o processo de
GPU do Electron 45 pode morrer (SIGSEGV) e o app fecha sozinho.

## Log do jogo

O app procura automaticamente em:

```text
~/.steam/steam/steamapps/common/Path of Exile 2/logs
~/.local/share/Steam/steamapps/common/Path of Exile 2/logs
~/.var/app/com.valvesoftware.Steam/.local/share/Steam/steamapps/common/Path of Exile 2/logs
~/snap/steam/common/.local/share/Steam/steamapps/common/Path of Exile 2/logs
```

e nas bibliotecas extras do `libraryfolders.vdf`. Também verifica o prefixo do Proton
(`compatdata/2694490/pfx/.../Documents/My Games/Path of Exile 2`) como reserva.

Se não achar, use **Configurações → Jogo → escolher o arquivo** e aponte para o `Client.txt` ou
`LatestClient.txt`. O status embaixo precisa ficar **“Lendo o log”** verde.

## Bandeja

No KDE a bandeja funciona direto. No GNOME pode ser necessário instalar a extensão de AppIndicator.

## Problemas conhecidos

- A bandeja e os atalhos globais dependem do ambiente: em Wayland nativo os atalhos globais do Electron não
  são registrados (use X11/XWayland).
- O tamanho/posição da janela do jogo não é lido no Linux (o X11 não dá a geometria por `xprop`): layouts e
  popups usam a tela inteira. Em jogo em janela, num monitor que não é o do cursor, o overlay pode abrir no
  monitor errado.
- O popup de item libera o mouse apenas enquanto o cursor está sobre ele (o `forward` do
  `setIgnoreMouseEvents` não existe no Linux), então os botões (Wiki, PoE2DB, Modificadores, Craft of Exile)
  respondem com o cursor em cima do cartão.
