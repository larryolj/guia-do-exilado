# Linux (beta)

O Guia do Exilado foi feito para Windows. No Linux ele funciona com o Path of Exile 2 rodando pelo **Proton/Steam**,
com estas limitações:

- Os overlays (HUD, popups) precisam do **X11/XWayland**. O app força `--ozone-platform=x11` quando existe `DISPLAY`.
  No Wayland nativo o compositor não deixa posicionar as janelas.
- O guia, o HUD, a leitura do `Client.txt`, os mapas, o regex e o item info (copiado à mão com `Ctrl+Alt+C`) funcionam.
- Ainda **não há envio de teclas** no Linux. Por isso os atalhos que mandam teclas ao jogo ficam desativados:
  omnikey (CapsLock), chat macros/hideout, checagem de preço automática e o ESC segurado para abrir o Guia.
  Isso evita que o app roube o ESC/CapsLock do jogo.
- A atualização automática não instala no Linux (as releases atuais são EXEs); use a página de Releases.
- A bandeja funciona no KDE. No GNOME pode ser necessário instalar a extensão de AppIndicator.

## Rodar

```bash
npm ci
npm run build
npx electron . --ozone-platform=x11
```

`npm run dev` também funciona: o processo principal já força X11 quando há `DISPLAY`.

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

Se não achar, use **Configurações → Jogo → escolher o arquivo** e aponte para o `Client.txt` ou `LatestClient.txt`.
O status embaixo precisa ficar **“Lendo o log”** verde.

## Limitações conhecidas

- O popup de item pode não receber o mouse para clicar nos links (o `forward` do Electron não existe no Linux).
- O preço automático, os chat macros e o ESC-sobre-o-jogo continuam pendentes de uma camada X11 (XTest/libX11).
- O jogo em **gamescope/Steam Deck** não é suportado: o overlay externo não aparece dentro do gamescope.

## Gerar pacote Linux (AppImage)

```bash
npm run appimage
```

O AppImage pronto para uso é gerado na pasta `release/`:

```text
release/Guia do Exilado-0.5.5-x86_64.AppImage
```

Para rodar diretamente:

```bash
./release/Guia\ do\ Exilado-*.AppImage
```
