_lectic_complete_queue() {
  local cur="${COMP_WORDS[COMP_CWORD]}"
  local opts='--stdin --list --edit --clear --drain --help'
  COMPREPLY=()
  if [[ "$cur" == -* ]]; then
    mapfile -t COMPREPLY < <(compgen -W "$opts" -- "$cur")
  elif [[ "$COMP_CWORD" -eq 2 ]]; then
    compopt -o filenames
    mapfile -t COMPREPLY < <(compgen -f -- "$cur")
  fi
}

lectic_register_completion queue _lectic_complete_queue
