//! A run of appended shots: a data-table paste past the end of its line.
//!
//! Every shot gets what [`Project::append_shot`] would give it run one after
//! another (the same refusals, session ids, credits and station names), but
//! the run is ONE edit: the layout is read and the anchors settle once, and
//! the topology and the shot-uuid index are not rebuilt between shots. Nothing
//! in the loop may ask for either (they are dropped at every push).

use std::collections::HashSet;
use std::sync::Arc;

use crate::station_naming::name_after_end;
use crate::{LineId, ShotData, StationId, SurveyCredit};

use super::super::{BuildError, EditContext, Project, Shot};
use super::shots::{stored_credit, CreatedShot};
use super::{EditError, Edited, Epilogue};

impl Project {
    /// [`Self::append_shot`] for each of `shots`, in order, as one edit
    /// (module docs). Refused as a whole when one of them is.
    pub fn append_shots(
        &mut self,
        line: LineId,
        shots: Vec<ShotData>,
    ) -> Result<Edited<Vec<CreatedShot>>, EditError> {
        self.apply_edit_no_identities(|p| {
            let created = p.append_shots_in_place(line, shots)?;
            Ok((created, Epilogue::settle(EditContext::geometry(line))))
        })
    }

    fn append_shots_in_place(
        &mut self,
        line: LineId,
        shots: Vec<ShotData>,
    ) -> Result<Vec<CreatedShot>, EditError> {
        let chain = self.line_stations(line).ok_or_else(EditError::line_gone)?;
        // The names the line shows (a junction by the name it knows it by).
        let shown = |s: &StationId| self.shown_name(*s).map(str::to_string);
        let mut names: HashSet<String> = chain.iter().filter_map(shown).collect();
        let mut previous = chain
            .last()
            .and_then(shown)
            .unwrap_or_else(|| chain.len().saturating_sub(1).to_string());
        let mut uuids: HashSet<String> = self
            .lines
            .iter()
            .flat_map(|l| l.shots.iter().map(|s| s.uuid.clone()))
            .collect();

        let mut created = Vec::with_capacity(shots.len());
        for mut data in shots {
            self.new_shot_refusal(line, &data)?;
            if let Some(uuid) = data.uuid.as_deref() {
                if uuids.contains(uuid) {
                    return Err(BuildError::ShotUuidTaken(uuid.to_string()).into());
                }
            }
            if data.credit().is_empty() {
                data.credit = self.credit_for_append(line)?;
            }
            let uuid = crate::Shot::uuid_or_mint(data.uuid.take());
            uuids.insert(uuid.clone());
            data.uuid = Some(uuid.clone());

            let name = name_after_end(&previous, names.iter().map(String::as_str));
            names.insert(name.clone());
            let station = self.mint_station(name.clone())?;
            previous = name;

            let l = self.line_mut(line).ok_or_else(EditError::line_gone)?;
            let shot = l.mint_shot_id();
            let index = l.shots.len();
            l.shots.push(Shot::from_data(shot, data, station));
            l.legacy_surveyor = None;
            l.legacy_date = None;
            created.push(CreatedShot {
                shot,
                uuid,
                index,
                station,
            });
        }
        Ok(created)
    }

    /// The credit a shot appended to `line` takes when it brings none: the
    /// last shot's, or a shot-less line's legacy surveyor and date.
    pub(super) fn credit_for_append(
        &self,
        line: LineId,
    ) -> Result<Option<Arc<SurveyCredit>>, EditError> {
        let l = self.line_or_refuse(line)?;
        Ok(match l.shots.last() {
            Some(last) => last.credit.clone(),
            None => stored_credit(SurveyCredit::from_legacy(
                l.legacy_surveyor.as_deref(),
                l.legacy_date,
            )),
        })
    }
}
