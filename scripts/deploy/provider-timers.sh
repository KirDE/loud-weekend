#!/usr/bin/env bash
# Timer lifecycle for the current provider workers. Never interrupt services:
# an acknowledged provider mutation may still be awaiting readback.
provider_jobs=(playlists-db playlists-youtube artist-enrichment)
paused_provider_timers=()
pause_provider_timers() {
  local failed=false load unit provider_job
  for provider_job in "${provider_jobs[@]}"; do
    unit="$service-collection-$provider_job.timer"
    load="$(systemctl show --property=LoadState --value "$unit" 2>/dev/null)" || { failed=true; continue; }
    case "$load" in
      not-found) [[ "$(systemctl is-active "$unit" 2>/dev/null || true)" == inactive ]] || failed=true ;;
      loaded)
        if [[ "$(systemctl is-active "$unit" 2>/dev/null || true)" == active ]]; then
          paused_provider_timers+=("$unit")
        fi
        systemctl disable --now "$unit" || failed=true ;;
      *) failed=true ;;
    esac
  done
  [[ "$failed" == false ]]
}
# After a failed deployment. A timer that was already off stays off.
resume_provider_timers() {
  local failed=false unit
  for unit in "${paused_provider_timers[@]}"; do
    systemctl enable --now "$unit" || failed=true
  done
  [[ "$failed" == false ]]
}
install_provider_timers() {
  local provider_job
  for provider_job in "${provider_jobs[@]}"; do
    systemctl enable --now "$service-collection-$provider_job.timer" && continue
    pause_provider_timers || true
    echo 'provider timer installation failed' >&2
    return 6
  done
}
