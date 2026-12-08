use anchor_lang::prelude::*;
use anchor_spl::token_interface::{
    self, Mint, TokenAccount, TokenInterface, TransferChecked,
};

declare_id!("Sw1ngRace1111111111111111111111111111111111");

pub const SCALE: u64 = 1_000_000;
pub const FEE_BPS: u64 = 200; // 2.00% CLOB quadratic fee
pub const BPS_DENOM: u64 = 10_000;

#[program]
pub mod swing_race {
    use super::*;

    /// Initialize a live Swing Prediction race market with an initial moving anchor,
    /// step stride (e.g. $2.00 or $5.00 in 1e6 micro-USD), target move count, and safety clock.
    pub fn initialize_race(
        ctx: Context<InitializeRace>,
        race_id: u64,
        asset_symbol: String,
        target_moves: u16,
        step_size_micro: u64,
        initial_anchor_micro: u64,
        safety_window_secs: i64,
    ) -> Result<()> {
        require!(
            !asset_symbol.is_empty() && asset_symbol.len() <= 16,
            SwingError::InvalidSymbol
        );
        require!(target_moves >= 10 && target_moves <= 500, SwingError::InvalidTarget);
        require!(step_size_micro > 0 && initial_anchor_micro > 0, SwingError::InvalidPrice);
        require!(safety_window_secs >= 60 && safety_window_secs <= 7200, SwingError::InvalidWindow);

        let now = Clock::get()?.unix_timestamp;
        let race = &mut ctx.accounts.race;
        race.authority = ctx.accounts.authority.key();
        race.collateral_mint = ctx.accounts.collateral_mint.key();
        race.vault = ctx.accounts.vault.key();
        race.race_id = race_id;
        race.asset_symbol = asset_symbol;
        race.target_moves = target_moves;
        race.step_size_micro = step_size_micro;
        race.anchor_micro = initial_anchor_micro;
        race.last_touch_micro = initial_anchor_micro;
        race.up_moves = 0;
        race.down_moves = 0;
        race.up_shares_outstanding = 0;
        race.down_shares_outstanding = 0;
        race.vault_balance_micro = 0;
        race.fees_collected_micro = 0;
        race.started_ts = now;
        race.expiry_ts = now + safety_window_secs;
        race.status = RaceStatus::Live;
        race.winner = WinnerSide::None;
        race.sha256_proof = [0u8; 32];
        race.bump = ctx.bumps.race;

        emit!(RaceInitialized {
            race_id,
            step_size_micro,
            initial_anchor_micro,
            target_moves,
            expiry_ts: race.expiry_ts,
        });
        Ok(())
    }

    /// Buy UP-first or DOWN-first race shares in USDC (6 decimals), crediting vault escrow
    /// after applying the 2% CLOB fee.
    pub fn buy_shares(
        ctx: Context<BuyShares>,
        is_up: bool,
        stake_micro: u64,
        share_price_micro: u64,
    ) -> Result<()> {
        let race = &mut ctx.accounts.race;
        require!(race.status == RaceStatus::Live, SwingError::RaceSettled);
        require!(stake_micro >= 10_000, SwingError::InvalidStake);
        require!(
            share_price_micro >= 10_000 && share_price_micro < SCALE,
            SwingError::InvalidPrice
        );

        let fee_micro = stake_micro
            .checked_mul(FEE_BPS)
            .ok_or(SwingError::MathOverflow)?
            / BPS_DENOM;
        let net_stake = stake_micro.saturating_sub(fee_micro);
        let shares_minted = ((net_stake as u128) * (SCALE as u128) / (share_price_micro as u128)) as u64;
        require!(shares_minted > 0, SwingError::ZeroShares);

        let cpi_accounts = TransferChecked {
            from: ctx.accounts.trader_token.to_account_info(),
            mint: ctx.accounts.collateral_mint.to_account_info(),
            to: ctx.accounts.vault.to_account_info(),
            authority: ctx.accounts.trader.to_account_info(),
        };
        let cpi_ctx = CpiContext::new(ctx.accounts.token_program.to_account_info(), cpi_accounts);
        token_interface::transfer_checked(cpi_ctx, stake_micro, ctx.accounts.collateral_mint.decimals)?;

        race.vault_balance_micro = race.vault_balance_micro.saturating_add(stake_micro);
        race.fees_collected_micro = race.fees_collected_micro.saturating_add(fee_micro);
        if is_up {
            race.up_shares_outstanding = race.up_shares_outstanding.saturating_add(shares_minted);
        } else {
            race.down_shares_outstanding = race.down_shares_outstanding.saturating_add(shares_minted);
        }

        let pos = &mut ctx.accounts.position;
        if pos.owner == Pubkey::default() {
            pos.owner = ctx.accounts.trader.key();
            pos.race = race.key();
            pos.bump = ctx.bumps.position;
        }
        if is_up {
            pos.up_shares = pos.up_shares.saturating_add(shares_minted);
        } else {
            pos.down_shares = pos.down_shares.saturating_add(shares_minted);
        }
        pos.cost_basis_micro = pos.cost_basis_micro.saturating_add(stake_micro);

        emit!(SharesBought {
            race_id: race.race_id,
            trader: ctx.accounts.trader.key(),
            is_up,
            stake_micro,
            shares_minted,
            fee_micro,
        });
        Ok(())
    }

    /// Exit a live UP or DOWN position early at live MTM probability before race settlement.
    pub fn cash_out(
        ctx: Context<CashOut>,
        is_up: bool,
        shares_to_burn: u64,
        mark_price_micro: u64,
    ) -> Result<()> {
        let race = &mut ctx.accounts.race;
        require!(race.status == RaceStatus::Live, SwingError::RaceSettled);
        require!(shares_to_burn > 0, SwingError::ZeroShares);
        require!(mark_price_micro > 0 && mark_price_micro < SCALE, SwingError::InvalidPrice);

        let pos = &mut ctx.accounts.position;
        let held = if is_up { pos.up_shares } else { pos.down_shares };
        require!(held >= shares_to_burn, SwingError::InsufficientShares);

        let payout_micro = ((shares_to_burn as u128) * (mark_price_micro as u128) / (SCALE as u128)) as u64;
        let clamped_payout = payout_micro.min(race.vault_balance_micro);

        if is_up {
            pos.up_shares -= shares_to_burn;
            race.up_shares_outstanding = race.up_shares_outstanding.saturating_sub(shares_to_burn);
        } else {
            pos.down_shares -= shares_to_burn;
            race.down_shares_outstanding = race.down_shares_outstanding.saturating_sub(shares_to_burn);
        }

        if clamped_payout > 0 {
            race.vault_balance_micro = race.vault_balance_micro.saturating_sub(clamped_payout);
            let race_id_bytes = race.race_id.to_le_bytes();
            let seeds: &[&[&[u8]]] = &[&[b"swing_race", race_id_bytes.as_ref(), &[race.bump]]];
            let cpi_accounts = TransferChecked {
                from: ctx.accounts.vault.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.trader_token.to_account_info(),
                authority: race.to_account_info(),
            };
            let cpi_ctx = CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                cpi_accounts,
                seeds,
            );
            token_interface::transfer_checked(cpi_ctx, clamped_payout, ctx.accounts.collateral_mint.decimals)?;
        }

        Ok(())
    }

    /// Record an audited real-time touch price, crediting +k UP or DOWN steps
    /// immediately whenever abs(touch - anchor) >= step_size_micro and shifting the anchor.
    pub fn record_touch_step(
        ctx: Context<RecordTouchStep>,
        touch_price_micro: u64,
        timestamp_ms: i64,
    ) -> Result<()> {
        let race = &mut ctx.accounts.race;
        require!(race.status == RaceStatus::Live, SwingError::RaceSettled);
        require!(touch_price_micro > 0 && timestamp_ms > 0, SwingError::InvalidPrice);

        let diff: i128 = (touch_price_micro as i128) - (race.anchor_micro as i128);
        let stride: i128 = race.step_size_micro as i128;
        let steps_raw = (diff.abs() / stride) as u16;

        race.last_touch_micro = touch_price_micro;
        if steps_raw > 0 {
            if diff > 0 {
                race.up_moves = race.up_moves.saturating_add(steps_raw);
                race.anchor_micro = ((race.anchor_micro as i128) + (steps_raw as i128) * stride) as u64;
            } else {
                race.down_moves = race.down_moves.saturating_add(steps_raw);
                race.anchor_micro = ((race.anchor_micro as i128) - (steps_raw as i128) * stride) as u64;
            }
            emit!(StepRecorded {
                race_id: race.race_id,
                is_up: diff > 0,
                steps: steps_raw,
                new_anchor_micro: race.anchor_micro,
                up_moves: race.up_moves,
                down_moves: race.down_moves,
                timestamp_ms,
            });
        }
        Ok(())
    }

    /// Settle the race once UP or DOWN reaches `target_moves`, or after `expiry_ts`.
    pub fn settle_race(
        ctx: Context<SettleRace>,
        winner: WinnerSide,
        sha256_proof: [u8; 32],
    ) -> Result<()> {
        let race = &mut ctx.accounts.race;
        require!(race.status == RaceStatus::Live, SwingError::RaceSettled);
        require!(winner != WinnerSide::None, SwingError::InvalidWinner);
        let now = Clock::get()?.unix_timestamp;
        let hit_target = race.up_moves >= race.target_moves || race.down_moves >= race.target_moves;
        require!(hit_target || now >= race.expiry_ts, SwingError::SettlementTooEarly);

        race.status = RaceStatus::Settled;
        race.winner = winner;
        race.sha256_proof = sha256_proof;

        emit!(RaceSettled {
            race_id: race.race_id,
            winner,
            up_moves: race.up_moves,
            down_moves: race.down_moves,
            sha256_proof,
        });
        Ok(())
    }

    /// Claim $1.00 USDC per winning share after settlement.
    pub fn claim_winnings(ctx: Context<ClaimWinnings>) -> Result<()> {
        let race = &mut ctx.accounts.race;
        require!(race.status == RaceStatus::Settled, SwingError::RaceNotSettled);
        let pos = &mut ctx.accounts.position;

        let winning_shares = match race.winner {
            WinnerSide::Up => pos.up_shares,
            WinnerSide::Down => pos.down_shares,
            WinnerSide::Tie => (pos.up_shares / 2).saturating_add(pos.down_shares / 2),
            WinnerSide::None => 0,
        };
        require!(winning_shares > 0, SwingError::NothingToClaim);

        let payout_micro = winning_shares.min(race.vault_balance_micro);
        pos.up_shares = 0;
        pos.down_shares = 0;

        if payout_micro > 0 {
            race.vault_balance_micro = race.vault_balance_micro.saturating_sub(payout_micro);
            let race_id_bytes = race.race_id.to_le_bytes();
            let seeds: &[&[&[u8]]] = &[&[b"swing_race", race_id_bytes.as_ref(), &[race.bump]]];
            let cpi_accounts = TransferChecked {
                from: ctx.accounts.vault.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.trader_token.to_account_info(),
                authority: race.to_account_info(),
            };
            let cpi_ctx = CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                cpi_accounts,
                seeds,
            );
            token_interface::transfer_checked(cpi_ctx, payout_micro, ctx.accounts.collateral_mint.decimals)?;
        }

        emit!(WinningsClaimed {
            race_id: race.race_id,
            trader: ctx.accounts.trader.key(),
            payout_micro,
        });
        Ok(())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum RaceStatus {
    Live,
    Settled,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum WinnerSide {
    None,
    Up,
    Down,
    Tie,
}

#[account]
pub struct SwingRace {
    pub authority: Pubkey,
    pub collateral_mint: Pubkey,
    pub vault: Pubkey,
    pub race_id: u64,
    pub asset_symbol: String,
    pub target_moves: u16,
    pub step_size_micro: u64,
    pub anchor_micro: u64,
    pub last_touch_micro: u64,
    pub up_moves: u16,
    pub down_moves: u16,
    pub up_shares_outstanding: u64,
    pub down_shares_outstanding: u64,
    pub vault_balance_micro: u64,
    pub fees_collected_micro: u64,
    pub started_ts: i64,
    pub expiry_ts: i64,
    pub status: RaceStatus,
    pub winner: WinnerSide,
    pub sha256_proof: [u8; 32],
    pub bump: u8,
}

#[account]
pub struct RacePosition {
    pub owner: Pubkey,
    pub race: Pubkey,
    pub up_shares: u64,
    pub down_shares: u64,
    pub cost_basis_micro: u64,
    pub bump: u8,
}

#[derive(Accounts)]
#[instruction(race_id: u64)]
pub struct InitializeRace<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    #[account(
        init,
        payer = authority,
        space = 8 + 32 + 32 + 32 + 8 + 20 + 2 + 8 + 8 + 8 + 2 + 2 + 8 + 8 + 8 + 8 + 8 + 8 + 1 + 1 + 32 + 1 + 32,
        seeds = [b"swing_race", race_id.to_le_bytes().as_ref()],
        bump
    )]
    pub race: Account<'info, SwingRace>,
    #[account(
        init,
        payer = authority,
        token::mint = collateral_mint,
        token::authority = race,
        seeds = [b"race_vault", race.key().as_ref()],
        bump
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct BuyShares<'info> {
    #[account(mut)]
    pub trader: Signer<'info>,
    #[account(mut)]
    pub race: Account<'info, SwingRace>,
    #[account(
        init_if_needed,
        payer = trader,
        space = 8 + 32 + 32 + 8 + 8 + 8 + 1 + 16,
        seeds = [b"race_pos", race.key().as_ref(), trader.key().as_ref()],
        bump
    )]
    pub position: Account<'info, RacePosition>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    #[account(mut, address = race.vault)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = collateral_mint, token::authority = trader)]
    pub trader_token: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CashOut<'info> {
    #[account(mut)]
    pub trader: Signer<'info>,
    #[account(mut)]
    pub race: Account<'info, SwingRace>,
    #[account(mut, has_one = race, constraint = position.owner == trader.key() @ SwingError::Unauthorized)]
    pub position: Account<'info, RacePosition>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    #[account(mut, address = race.vault)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = collateral_mint, token::authority = trader)]
    pub trader_token: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct RecordTouchStep<'info> {
    #[account(address = race.authority @ SwingError::Unauthorized)]
    pub authority: Signer<'info>,
    #[account(mut)]
    pub race: Account<'info, SwingRace>,
}

#[derive(Accounts)]
pub struct SettleRace<'info> {
    #[account(address = race.authority @ SwingError::Unauthorized)]
    pub authority: Signer<'info>,
    #[account(mut)]
    pub race: Account<'info, SwingRace>,
}

#[derive(Accounts)]
pub struct ClaimWinnings<'info> {
    #[account(mut)]
    pub trader: Signer<'info>,
    #[account(mut)]
    pub race: Account<'info, SwingRace>,
    #[account(mut, has_one = race, constraint = position.owner == trader.key() @ SwingError::Unauthorized)]
    pub position: Account<'info, RacePosition>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    #[account(mut, address = race.vault)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = collateral_mint, token::authority = trader)]
    pub trader_token: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[event]
pub struct RaceInitialized {
    pub race_id: u64,
    pub step_size_micro: u64,
    pub initial_anchor_micro: u64,
    pub target_moves: u16,
    pub expiry_ts: i64,
}

#[event]
pub struct SharesBought {
    pub race_id: u64,
    pub trader: Pubkey,
    pub is_up: bool,
    pub stake_micro: u64,
    pub shares_minted: u64,
    pub fee_micro: u64,
}

#[event]
pub struct StepRecorded {
    pub race_id: u64,
    pub is_up: bool,
    pub steps: u16,
    pub new_anchor_micro: u64,
    pub up_moves: u16,
    pub down_moves: u16,
    pub timestamp_ms: i64,
}

#[event]
pub struct RaceSettled {
    pub race_id: u64,
    pub winner: WinnerSide,
    pub up_moves: u16,
    pub down_moves: u16,
    pub sha256_proof: [u8; 32],
}

#[event]
pub struct WinningsClaimed {
    pub race_id: u64,
    pub trader: Pubkey,
    pub payout_micro: u64,
}

#[error_code]
pub enum SwingError {
    #[msg("Invalid asset symbol")]
    InvalidSymbol,
    #[msg("Invalid target moves")]
    InvalidTarget,
    #[msg("Invalid price or step size")]
    InvalidPrice,
    #[msg("Invalid safety window")]
    InvalidWindow,
    #[msg("Race is already settled")]
    RaceSettled,
    #[msg("Stake amount too small")]
    InvalidStake,
    #[msg("Zero shares computed")]
    ZeroShares,
    #[msg("Insufficient shares")]
    InsufficientShares,
    #[msg("Unauthorized caller")]
    Unauthorized,
    #[msg("Target not reached and expiry not elapsed")]
    SettlementTooEarly,
    #[msg("Race is not settled yet")]
    RaceNotSettled,
    #[msg("Invalid winner selection")]
    InvalidWinner,
    #[msg("Nothing to claim")]
    NothingToClaim,
    #[msg("Arithmetic overflow")]
    MathOverflow,
}
