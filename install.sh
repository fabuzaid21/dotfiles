#! /usr/bin/env bash

set -x 

CURR_DIR=`pwd`
cd $HOME


ln -sfn ${CURR_DIR}/.bashrc .bashrc.user
ln -sfn ${CURR_DIR}/.zshrc
ln -sfn ${CURR_DIR}/.gdbinit
ln -sfn ${CURR_DIR}/.git-completion.bash
ln -sfn ${CURR_DIR}/.gitconfig
ln -sfn ${CURR_DIR}/.inputrc
ln -sfn ${CURR_DIR}/.pyrc
ln -sfn ${CURR_DIR}/.tmux.conf
ln -sfn ${CURR_DIR}/.sqliterc
ln -sfn ${CURR_DIR}/.ctags
ln -sfn ${CURR_DIR}/.psqlrc

for dir in "mise" "hunk" "herdr"; do
  mkdir -p .config/${dir} # make sure the directory exists before we create the symlink
  ln -sfn ${CURR_DIR}/${dir}-config.toml .config/${dir}/config.toml
done 

for dir in "ghostty"; do
  mkdir -p .config/${dir} # make sure the directory exists before we create the symlink
  ln -sfn ${CURR_DIR}/${dir}-config .config/${dir}/config
done 

# Herdr desktop app (~/.config/herdr-app holds app-generated files too, so link only ours)
mkdir -p .config/herdr-app/themes
ln -sfn ${CURR_DIR}/herdr-app/settings.json .config/herdr-app/settings.json
for theme in ${CURR_DIR}/herdr-app/themes/*.json; do
  ln -sfn ${theme} .config/herdr-app/themes/$(basename ${theme})
done
mkdir -p .config/herdr-app/layouts
for layout in ${CURR_DIR}/herdr-app/layouts/*.json; do
  ln -sfn ${layout} .config/herdr-app/layouts/$(basename ${layout})
done
mkdir -p .config/herdr-app/mods
for mod in ${CURR_DIR}/herdr-app/mods/*/; do
  ln -sfn ${mod%/} .config/herdr-app/mods/$(basename ${mod})
done

# Scripts: symlink everything in bin/ into ~/.local/bin
mkdir -p .local/bin
for script in ${CURR_DIR}/bin/*; do
  ln -sfn ${script} .local/bin/$(basename ${script})
done
#(crontab -l 2>/dev/null; echo "1 * * * * ctags -R -o ~/tags ~/src") | crontab -
