#!/usr/bin/env bash
# Timer lifecycle for the current provider workers. Never interrupt services:
# an acknowledged provider mutation may still be awaiting readback.
# A marker per job tells this or the next healthy deployment to start its timer.
# A timer that is off without a marker is an operator pause and stays off.
provider_jobs=(playlists-db playlists-youtube artist-enrichment)
paused_provider_timers=()
pause_provider_timers() {
  local failed=false load active unit marker provider_job
  for provider_job in "${provider_jobs[@]}"; do
    unit="$service-collection-$provider_job.timer"
    marker="$scheduler_state/rearm-pending-$provider_job"
    load="$(systemctl show --property=LoadState --value "$unit" 2>/dev/null)" || { failed=true; continue; }
    active="$(systemctl is-active "$unit" 2>/dev/null || true)"
    case "$load/$active" in
      not-found/inactive) : > "$marker" || failed=true ;;
      loaded/*)
        if [[ "$active" == active ]]; then
          : > "$marker" || { failed=true; continue; }
          paused_provider_timers+=("$provider_job")
        elif [[ "/var/lib/systemd/timers/stamp-$unit" -nt "$marker" ]]; then
          # It ran after the failed deployment, so an operator started and paused it.
          rm -f -- "$marker"
        fi
        systemctl disable --now "$unit" || failed=true
        # The timer may have run until now. Only a later run may drop its marker.
        [[ ! -e "$marker" ]] || : > "$marker" || failed=true ;;
      *) failed=true ;;
    esac
  done
  [[ "$failed" == false ]]
}
# After a failed deployment. A timer that was already off stays off.
resume_provider_timers() {
  local failed=false provider_job
  for provider_job in "${paused_provider_timers[@]}"; do
    systemctl enable --now "$service-collection-$provider_job.timer" || { failed=true; continue; }
    # It runs again, so a later pause by an operator must not look like the end of this deployment.
    rm -f -- "$scheduler_state/rearm-pending-$provider_job"
  done
  [[ "$failed" == false ]]
}
install_provider_timers() {
  local unit provider_job
  for provider_job in "${provider_jobs[@]}"; do
    unit="$service-collection-$provider_job.timer"
    if [[ ! -e "$scheduler_state/rearm-pending-$provider_job" ]]; then
      echo "$unit was already off and stays off; to start it, run: systemctl enable --now $unit" >&2
      continue
    fi
    systemctl enable --now "$unit" && continue
    pause_provider_timers || true
    echo 'provider timer installation failed' >&2
    return 6
  done
  rm -f -- "${provider_jobs[@]/#/$scheduler_state/rearm-pending-}"
}
